'use strict';
/**
 * Hikvision ISAPI event listener (DS-KV6124-WBE1 and other intercoms/cameras).
 * Zero dependencies. Designed so it can later be wrapped in a Node-RED node:
 * it is an EventEmitter with start()/stop().
 *
 * Events emitted:
 *   'connected'            stream opened
 *   'event'  (evt)         every parsed event: { type, state, channel, time, raw, format }
 *   'raw'    (part)        every multipart part: { headers, body(Buffer), contentType }
 *   'error'  (err)
 *   'disconnected'         stream closed (auto-reconnect follows)
 */
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { createLogger, consoleSink } = require('./logger');

const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');

function parseChallenge(header) {
  const out = {};
  const re = /(\w+)=(?:"([^"]*)"|([^\s,]+))/g;
  let m;
  while ((m = re.exec(header))) out[m[1]] = m[2] !== undefined ? m[2] : m[3];
  return out;
}

class HikEvents extends EventEmitter {
  /**
   * @param {object} o  host, port=80, user, password, https=false,
   *                    path='/ISAPI/Event/notification/alertStream',
   *                    rejectUnauthorized=false, reconnectMs=5000, debug=false
   */
  constructor(o) {
    super();
    this.o = Object.assign(
      { port: 80, https: false, path: '/ISAPI/Event/notification/alertStream',
        rejectUnauthorized: false, reconnectMs: 5000, debug: false }, o);
    this.nc = 0;
    this.stopped = true;
    this.req = null;
    this.timer = null;
    // all output goes through one leveled logger (off < error < warn < info < debug)
    this.logger = this.o.logger || createLogger(this.o.debug ? 'debug' : (this.o.logLevel || 'warn'), consoleSink);
  }

  start() {
    this.stopped = false;
    this.retrying = false;
    this._connect(null);
  }

  stop() {
    this.stopped = true;
    this.retrying = false;
    clearTimeout(this.timer);
    if (this.req) this.req.destroy();
  }

  _authHeader(ch, method, uri) {
    const { user, password } = this.o;
    const cnonce = crypto.randomBytes(8).toString('hex');
    const nc = (++this.nc).toString(16).padStart(8, '0');
    const qop = ch.qop ? ch.qop.split(',')[0].trim() : null;
    const algo = (ch.algorithm || 'MD5').toUpperCase();
    let ha1 = md5(`${user}:${ch.realm}:${password}`);
    if (algo === 'MD5-SESS') ha1 = md5(`${ha1}:${ch.nonce}:${cnonce}`);
    const ha2 = md5(`${method}:${uri}`);
    const response = qop
      ? md5(`${ha1}:${ch.nonce}:${nc}:${cnonce}:${qop}:${ha2}`)
      : md5(`${ha1}:${ch.nonce}:${ha2}`);
    let h = `Digest username="${user}", realm="${ch.realm}", nonce="${ch.nonce}", uri="${uri}", ` +
            `algorithm=${algo === 'MD5-SESS' ? 'MD5-sess' : 'MD5'}, response="${response}"`;
    if (qop) h += `, qop=${qop}, nc=${nc}, cnonce="${cnonce}"`;
    if (ch.opaque) h += `, opaque="${ch.opaque}"`;
    return h;
  }

  _connect(auth) {
    if (this.stopped) return;
    const { host, port, path } = this.o;
    this.logger.debug(`connecting to ${host}:${port}${path}${auth ? ' (with credentials)' : ''}`);
    const lib = this.o.https ? https : http;
    const headers = { Accept: '*/*', Connection: 'keep-alive' };
    if (auth) headers.Authorization = auth;
    const req = lib.request({
      host, port, path, method: 'GET', headers,
      rejectUnauthorized: this.o.rejectUnauthorized,
    });
    this.req = req;

    req.on('response', (res) => {
      this.logger.debug(`HTTP ${res.statusCode} ${res.headers['content-type'] || ''}`);
      if (res.statusCode === 401 && !auth) {
        const ch = parseChallenge(res.headers['www-authenticate'] || '');
        res.resume();
        if (!ch.nonce) return this._fail(new Error('401 without Digest challenge'));
        this.logger.debug(`401: answering Digest challenge (realm ${ch.realm})`);
        // new connection with credentials (device closes after 401)
        return this._connect(this._authHeader(ch, 'GET', path));
      }
      if (res.statusCode !== 200) {
        let b = '';
        res.on('data', (d) => (b += d));
        res.on('end', () => {
          const msgM = /<errorMsg>([^<]*)/i.exec(b);
          const hint = res.statusCode === 500
            ? ' (device probably allows only ONE alertStream subscriber - close other clients)' : '';
          this._fail(new Error(`HTTP ${res.statusCode}: ${msgM ? msgM[1] : b.replace(/\s+/g, ' ').slice(0, 1000)}${hint}`));
        });
        return;
      }
      this.attempt = 0;
      this.logger.debug(`login accepted: HTTP 200, event stream open (${res.headers['content-type'] || 'no content-type'})`);
      this.logger.info(`connected to ${host}:${port}, waiting for events`);
      this.emit('connected');
      this._readMultipart(res);
      res.on('close', () => this._fail(null));
      res.on('error', (e) => this._fail(e));
    });
    req.on('error', (e) => { if (req === this.req) this._fail(e); });
    // Never wait forever: connect/idle timeout. The device sends a heartbeat about
    // every 30 s, so 90 s of silence means the connection is dead.
    req.setTimeout(this.o.idleTimeoutMs || 90000, () => {
      if (req === this.req) this._fail(new Error('no data from device for 90 s (heartbeat missing)'));
    });
    req.setNoDelay(true);
    req.end();
  }

  _fail(err) {
    if (this.stopped || this.retrying) return;
    this.retrying = true;
    // exponential backoff: 5 s, 10 s, 20 s ... capped at 60 s; reset on a good connection
    this.attempt = (this.attempt || 0) + 1;
    const delay = Math.min(this.o.reconnectMs * 2 ** (this.attempt - 1), 60000);
    if (err) this.logger.error(`connection failed: ${err.message}; retry ${this.attempt} in ${delay / 1000} s`);
    else this.logger.warn(`stream closed by the device; retry ${this.attempt} in ${delay / 1000} s`);
    // 'error' is already logged above; emit it only if someone listens (an EventEmitter throws otherwise)
    if (err && this.listenerCount('error') > 0) this.emit('error', err);
    this.emit('disconnected');
    if (this.req) this.req.destroy();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.retrying = false; this._connect(null); }, delay);
  }

  /**
   * Parse multipart/mixed stream. Hikvision boundary is usually "boundary"
   * and parts carry Content-Length; JSON/XML parts and pictures are interleaved.
   * We split on "--boundary" lines, which also works if Content-Length is missing.
   */
  _readMultipart(res) {
    const ct = res.headers['content-type'] || '';
    const bm = /boundary="?([^";]+)"?/i.exec(ct);
    const boundary = '--' + (bm ? bm[1] : 'boundary');
    const marker = Buffer.from(boundary);
    let buf = Buffer.alloc(0);

    res.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const first = buf.indexOf(marker);
        if (first < 0) { if (buf.length > 1e6) buf = Buffer.alloc(0); return; }
        // Fast path: Content-Length known -> emit as soon as the body is complete
        // (otherwise every event would be delivered only when the NEXT one starts).
        const after = buf.slice(first + marker.length);
        const hEnd = after.indexOf('\r\n\r\n');
        if (hEnd >= 0) {
          const lm = /content-length:\s*(\d+)/i.exec(after.slice(0, hEnd).toString());
          if (lm) {
            const total = hEnd + 4 + parseInt(lm[1], 10);
            if (after.length < total) return; // body incomplete
            this._handlePart(after.slice(0, total));
            buf = after.slice(total);
            continue;
          }
        }
        const next = buf.indexOf(marker, first + marker.length);
        if (next < 0) return; // no Content-Length: wait for next boundary
        const part = buf.slice(first + marker.length, next);
        buf = buf.slice(next);
        this._handlePart(part);
      }
    });
  }

  _handlePart(part) {
    // strip leading CRLF, split headers / body
    let p = part;
    while (p.length && (p[0] === 0x0d || p[0] === 0x0a)) p = p.slice(1);
    if (!p.length || (p.length >= 2 && p.slice(0, 2).toString() === '--')) return;
    let sep = p.indexOf('\r\n\r\n'), sepLen = 4;
    if (sep < 0) { sep = p.indexOf('\n\n'); sepLen = 2; }
    if (sep < 0) { this.logger.debug(`ignored a part without a header separator (${p.length}B)`); return; }
    const headers = {};
    p.slice(0, sep).toString().split(/\r?\n/).forEach((l) => {
      const i = l.indexOf(':');
      if (i > 0) headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim();
    });
    let body = p.slice(sep + sepLen);
    const len = parseInt(headers['content-length'], 10);
    if (!isNaN(len) && len <= body.length) body = body.slice(0, len);
    const contentType = (headers['content-type'] || '').toLowerCase();
    const partObj = { headers, body, contentType };
    this.emit('raw', partObj);
    this.logger.debug(`part ${contentType || 'unknown type'} ${body.length}B`);

    if (contentType.startsWith('image/')) { this.logger.debug(`ignored image part (${contentType}, ${body.length}B)`); return; }
    const text = body.toString('utf8').trim();
    if (!text) { this.logger.debug('ignored an empty part'); return; }
    try {
      const evt = contentType.includes('json') || text[0] === '{' ? parseJson(text) : parseXml(text);
      if (evt) {
        // The device replays its stored log on connect: drop events whose
        // timestamp is older than maxAgeSec (default 60 s) => live events only.
        const maxAge = this.o.maxAgeSec === undefined ? 60 : this.o.maxAgeSec;
        const t = evt.time ? Date.parse(evt.time) : NaN;
        if (maxAge > 0 && !isNaN(t) && Date.now() - t > maxAge * 1000) {
          this.logger.debug(`dropped old event (replay of the device log, older than ${maxAge} s): ${describe(evt)}`);
          return;
        }
        this.logger.debug(`event: ${describe(evt)}`);
        this.emit('event', evt);
      } else {
        this.logger.debug(`ignored a part that is not an event: ${text.slice(0, 120)}`);
      }
    } catch (e) { this.logger.warn(`could not parse an event: ${e.message}; part starts with: ${text.slice(0, 200)}`); }
  }
}

// One-line description of an event for logs (no secrets in events).
function describe(e) {
  const a = e.raw && e.raw.AccessControllerEvent;
  return `${e.type || 'unknown'} ${e.state || ''}${a ? ` major=${a.majorEventType} minor=${a.subEventType} serial=${a.serialNo}` : ''} @${e.time || 'no time'}`;
}

function parseJson(text) {
  const j = JSON.parse(text);
  return {
    format: 'json',
    type: j.eventType || null,
    state: j.eventState || null,
    channel: j.channelID ?? j.channelId ?? null,
    time: j.dateTime || null,
    description: j.eventDescription || null,
    raw: j,
  };
}

function tag(xml, name) {
  const m = new RegExp(`<${name}[^>]*>([^<]*)</${name}>`, 'i').exec(xml);
  return m ? m[1].trim() : null;
}

function parseXml(xml) {
  if (!/<EventNotificationAlert/i.test(xml)) return { format: 'xml', type: null, raw: xml };
  return {
    format: 'xml',
    type: tag(xml, 'eventType'),
    state: tag(xml, 'eventState'),
    channel: tag(xml, 'channelID') || tag(xml, 'dynChannelID'),
    time: tag(xml, 'dateTime'),
    description: tag(xml, 'eventDescription'),
    raw: xml,
  };
}

module.exports = { HikEvents, parseXml, parseJson, describe };

// ---- CLI ----------------------------------------------------------------
if (require.main === module) {
  const a = Object.fromEntries(process.argv.slice(2).map((s) => {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(s); return m ? [m[1], m[2] ?? true] : [s, true];
  }));
  const host = a.host || process.env.HIK_HOST;
  const user = a.user || process.env.HIK_USER || 'admin';
  const password = a.pass || process.env.HIK_PASS;
  if (!host || !password) {
    console.error('Usage: node hik-events.js --host=192.168.1.50 [--user=admin] --pass=SECRET [--port=80] [--https] [--log=off|error|warn|info|debug] [--debug] [--raw] [--all]\n' +
                  '   or set HIK_HOST / HIK_USER / HIK_PASS');
    process.exit(1);
  }
  const hik = new HikEvents({ host, user, password, port: +(a.port || (a.https ? 443 : 80)),
                              https: !!a.https,
                              logLevel: typeof a.log === 'string' ? a.log : (a.debug ? 'debug' : 'info'),
                              maxAgeSec: a['max-age'] !== undefined ? +a['max-age'] : 60 });
  // connection state and errors are logged by the library itself (see --log)
  hik.on('event', (e) => {
    if (e.type === 'videoloss' && !a.all) return; // heartbeat; show with --all
    const ace = e.raw && e.raw.AccessControllerEvent;
    const known = ace ? require('./codes')[`${ace.majorEventType}:${ace.subEventType}`] : null;
    const name = known ? `${known.action} (${known.label})`
      : ace ? `unknown_${ace.majorEventType}_${ace.subEventType}` : e.type;
    console.log(`${new Date().toISOString()}  ${name}  [${e.type} ${e.state} ch=${e.channel}]`);
    if (a.raw || a.all) console.log(typeof e.raw === 'string' ? e.raw : JSON.stringify(e.raw, null, 2));
  });
  if (a.raw) hik.on('raw', (p) => console.log('# part', p.contentType, p.body.length + 'B'));
  hik.start();
  process.on('SIGINT', () => { hik.stop(); process.exit(0); });
}
