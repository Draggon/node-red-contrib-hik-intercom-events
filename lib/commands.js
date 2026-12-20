'use strict';
// Commands sent TO the intercom (open door, hang up). One-shot digest-authenticated requests;
// they never use the device's single alertStream slot.
// Endpoints and bodies follow the ISAPI VideoIntercom API (and the Hikvision-Ultimate Doorbell node).
const http = require('http');
const https = require('https');
const crypto = require('crypto');

const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function digest(ch, user, password, method, uri) {
  const cnonce = crypto.randomBytes(8).toString('hex');
  const qop = ch.qop ? ch.qop.split(',')[0].trim() : null;
  const ha1 = md5(`${user}:${ch.realm}:${password}`);
  const ha2 = md5(`${method}:${uri}`);
  const response = qop ? md5(`${ha1}:${ch.nonce}:00000001:${cnonce}:${qop}:${ha2}`) : md5(`${ha1}:${ch.nonce}:${ha2}`);
  let h = `Digest username="${user}", realm="${ch.realm}", nonce="${ch.nonce}", uri="${uri}", response="${response}"`;
  if (qop) h += `, qop=${qop}, nc=00000001, cnonce="${cnonce}"`;
  if (ch.opaque) h += `, opaque="${ch.opaque}"`;
  return h;
}

function once(o, method, path, body, contentType, auth) {
  return new Promise((resolve, reject) => {
    const lib = o.https ? https : http;
    const headers = {};
    if (auth) headers.Authorization = auth;
    if (body) { headers['Content-Type'] = contentType; headers['Content-Length'] = Buffer.byteLength(body); }
    const req = lib.request({ host: o.host, port: o.port, path, method, headers, rejectUnauthorized: false }, (res) => {
      let text = '';
      res.on('data', (d) => { if (text.length < 200000) text += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
    });
    req.setTimeout(o.timeoutMs, () => req.destroy(new Error(`timeout after ${o.timeoutMs / 1000} s`)));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

// o: { host, port, https, user, password, timeoutMs }. Answers the Digest challenge.
async function request(o, method, path, body, contentType) {
  let r = await once(o, method, path, body, contentType, null);
  if (r.status !== 401) return r;
  const ch = {};
  (r.headers['www-authenticate'] || '').replace(/(\w+)=(?:"([^"]*)"|([^\s,]+))/g, (_, k, q, u) => (ch[k] = q !== undefined ? q : u));
  if (!ch.nonce) return r;
  return once(o, method, path, body, contentType, digest(ch, o.user, o.password || '', method, path));
}

const ok = (r) => r.status >= 200 && r.status < 300;
const statusText = (r) => `HTTP ${r.status}${r.body ? ': ' + r.body.replace(/\s+/g, ' ').slice(0, 160) : ''}`;

// door: integer 1..16. Tries the ISAPI 2.0 call first, then the older AccessControl call.
async function openDoor(o, door) {
  const n = door === true ? 1 : Number(door);
  if (!Number.isInteger(n) || n < 1 || n > 16) return { ok: false, door: door, error: `invalid door number "${door}" (use 1, 2, ...)` };
  const xml = '<RemoteOpenDoor version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema">' +
    `<gateWayIndex>${n}</gateWayIndex><command>unlock</command><controlSrc>node-red-hik-intercom</controlSrc></RemoteOpenDoor>`;
  let r = await request(o, 'PUT', '/ISAPI/VideoIntercom/remoteOpenDoor', xml, 'application/xml');
  if (ok(r)) return { ok: true, door: n, status: r.status, via: 'VideoIntercom/remoteOpenDoor' };
  if (r.status === 401 || r.status === 403) return { ok: false, door: n, status: r.status, error: `not allowed (${statusText(r)})` };
  const first = statusText(r);
  r = await request(o, 'PUT', `/ISAPI/AccessControl/RemoteControl/door/${n}`, '<RemoteControlDoor><cmd>open</cmd></RemoteControlDoor>', 'application/xml');
  if (ok(r)) return { ok: true, door: n, status: r.status, via: 'AccessControl/RemoteControl/door' };
  return { ok: false, door: n, status: r.status, error: `${first}; fallback ${statusText(r)}` };
}

// Stop ringing, then send hangUp and reject (the device ignores the ones that don't apply).
async function hangUp(o, delayMs = 1000) {
  const steps = [];
  let r = await request(o, 'DELETE', '/ISAPI/VideoIntercom/ring', '', null);
  steps.push({ step: 'stop ringing', status: r.status, ok: ok(r) });
  for (const cmdType of ['hangUp', 'reject']) {
    await sleep(delayMs);
    r = await request(o, 'PUT', '/ISAPI/VideoIntercom/callSignal?format=json', JSON.stringify({ CallSignal: { cmdType } }), 'application/json');
    steps.push({ step: cmdType, status: r.status, ok: ok(r) });
  }
  const any = steps.some((s) => s.ok);
  return { ok: any, steps, error: any ? undefined : `no step accepted (${steps.map((s) => `${s.step}: HTTP ${s.status}`).join(', ')})` };
}

// Read-only: current call state of the intercom: "idle" | "ring" | "onCall".
async function getCallStatus(o) {
  const r = await request(o, 'GET', '/ISAPI/VideoIntercom/callStatus?format=json', '', null);
  if (!ok(r)) {
    return { ok: false, status: r.status, unsupported: r.status === 404 || r.status === 501, error: statusText(r) };
  }
  try {
    const j = JSON.parse(r.body);
    const c = j.CallStatus || j;
    const s = c.status || c.callStatus;
    if (typeof s === 'string') return { ok: true, status: s };
  } catch (e) { /* fall through */ }
  return { ok: false, error: `unrecognised call status answer: ${r.body.replace(/\s+/g, ' ').slice(0, 120)}` };
}

// Read-only: which VideoIntercom features the device reports (<isSupportXxx>true|false</...>).
async function getCapabilities(o) {
  const r = await request(o, 'GET', '/ISAPI/VideoIntercom/capabilities', '', null);
  if (!ok(r)) return { ok: false, status: r.status, error: statusText(r) };
  const flags = {};
  r.body.replace(/<isSupport(\w+)>\s*(true|false)\s*<\/isSupport\1>/g, (_, name, v) => { flags[name] = v === 'true'; });
  const names = Object.keys(flags);
  if (!names.length) return { ok: false, error: 'the device answered, but no isSupport... flags were found' };
  return { ok: true, flags, supported: names.filter((n) => flags[n]), unsupported: names.filter((n) => !flags[n]) };
}

module.exports = { openDoor, hangUp, getCallStatus, getCapabilities, request };
