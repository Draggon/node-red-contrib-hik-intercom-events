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
  }

  log(...a) { if (this.o.debug) console.error('[hik]', ...a); }

  start() {
    this.stopped = false;
    this._connect(null);
  }

  stop() {
    this.stopped = true;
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
    const lib = this.o.https ? https : http;
    const headers = { Accept: '*/*', Connection: 'keep-alive' };
    if (auth) headers.Authorization = auth;
    const req = lib.request({
      host, port, path, method: 'GET', headers,
      rejectUnauthorized: this.o.rejectUnauthorized,
    });
    this.req = req;

    req.on('response', (res) => {
      this.log('HTTP', res.statusCode, res.headers['content-type']);
      if (res.statusCode === 401 && !auth) {
        const ch = parseChallenge(res.headers['www-authenticate'] || '');
        res.resume();
        if (!ch.nonce) return this._fail(new Error('401 without Digest challenge'));
        // new connection with credentials (device closes after 401)
        return this._connect(this._authHeader(ch, 'GET', path));
      }
      if (res.statusCode !== 200) {
        let b = '';
        res.on('data', (d) => (b += d));
        res.on('end', () => this._fail(new Error(`HTTP ${res.statusCode}: ${b.slice(0, 300)}`)));
        return;
      }
      this.emit('connected');
      this._readMultipart(res);
      res.on('close', () => this._fail(null));
      res.on('error', (e) => this._fail(e));
    });
    req.on('error', (e) => this._fail(e));
    req.setNoDelay(true);
    req.end();
  }

  _fail(err) {
    if (this.stopped) return;
    if (err) this.emit('error', err);
    this.emit('disconnected');
    if (this.req) this.req.destroy();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this._connect(null), this.o.reconnectMs);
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
    if (sep < 0) return;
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

    if (contentType.startsWith('image/')) return;
    const text = body.toString('utf8').trim();
    if (!text) return;
    try {
      const evt = contentType.includes('json') || text[0] === '{' ? parseJson(text) : parseXml(text);
      if (evt) {
        // The device replays its stored log on connect: drop events whose
        // timestamp is older than maxAgeSec (default 60 s) => live events only.
        const maxAge = this.o.maxAgeSec === undefined ? 60 : this.o.maxAgeSec;
        const t = evt.time ? Date.parse(evt.time) : NaN;
        if (maxAge > 0 && !isNaN(t) && Date.now() - t > maxAge * 1000) {
          this.log('skip old event', evt.time);
          return;
        }
        this.emit('event', evt);
      }
    } catch (e) { this.log('parse error', e.message, text.slice(0, 200)); }
  }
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

module.exports = { HikEvents, parseXml, parseJson };

// ---- CLI ----------------------------------------------------------------
if (require.main === module) {
  const a = Object.fromEntries(process.argv.slice(2).map((s) => {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(s); return m ? [m[1], m[2] ?? true] : [s, true];
  }));
  const host = a.host || process.env.HIK_HOST;
  const user = a.user || process.env.HIK_USER || 'admin';
  const password = a.pass || process.env.HIK_PASS;
  if (!host || !password) {
    console.error('Usage: node hik-events.js --host=192.168.1.50 [--user=admin] --pass=SECRET [--port=80] [--https] [--debug] [--raw]\n' +
                  '   or set HIK_HOST / HIK_USER / HIK_PASS');
    process.exit(1);
  }
  const hik = new HikEvents({ host, user, password, port: +(a.port || (a.https ? 443 : 80)),
                              https: !!a.https, debug: !!a.debug,
                              maxAgeSec: a['max-age'] !== undefined ? +a['max-age'] : 60 });
  hik.on('connected', () => console.log('# connected to alertStream'));
  hik.on('disconnected', () => console.log('# disconnected, retrying...'));
  hik.on('error', (e) => console.error('# error:', e.message));
  hik.on('event', (e) => {
    if (e.type === 'videoloss' && e.state === 'inactive' && !a.all) { /* keep: heartbeat-like */ }
    console.log(new Date().toISOString(), e.type, e.state, 'ch=' + e.channel);
    console.log(typeof e.raw === 'string' ? e.raw : JSON.stringify(e.raw, null, 2));
  });
  if (a.raw) hik.on('raw', (p) => console.log('# part', p.contentType, p.body.length + 'B'));
  hik.start();
  process.on('SIGINT', () => { hik.stop(); process.exit(0); });
}
