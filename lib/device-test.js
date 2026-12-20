'use strict';
// One-shot digest-authenticated requests with a hard timeout.
// Does NOT use the device's single alertStream slot, so it is safe to run while connected.
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');

function rawGet(o, path, auth) {
  return new Promise((resolve, reject) => {
    const lib = o.https ? https : http;
    const req = lib.request({
      host: o.host, port: o.port, path, method: 'GET',
      headers: auth ? { Authorization: auth } : {}, rejectUnauthorized: false,
    }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; if (body.length > 20000) req.destroy(); });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.setTimeout(o.timeoutMs, () => req.destroy(new Error(`timeout after ${o.timeoutMs / 1000} s`)));
    req.on('error', reject);
    req.end();
  });
}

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

// GET path; if the device asks for a login, answer the Digest challenge.
// Returns { status, body, challenged } - challenged=false means the path was served WITHOUT a login.
async function get(o, path, user, password) {
  let r = await rawGet(o, path, null);
  if (r.status !== 401) return { status: r.status, body: r.body, challenged: false };
  const ch = {};
  (r.headers['www-authenticate'] || '').replace(/(\w+)=(?:"([^"]*)"|([^\s,]+))/g, (_, k, q, u) => (ch[k] = q !== undefined ? q : u));
  if (!ch.nonce) return { status: 401, body: '', challenged: true, noDigest: true };
  r = await rawGet(o, path, digest(ch, user, password, 'GET', path));
  return { status: r.status, body: r.body, challenged: true };
}

const tag = (x, n) => { const m = new RegExp(`<${n}>([^<]*)</${n}>`, 'i').exec(x); return m ? m[1] : null; };

// Endpoints that always require a valid login (deviceInfo may be open on some firmware).
const PROTECTED = ['/ISAPI/Security/userCheck', '/ISAPI/System/Network/interfaces'];

async function testConnection({ host, port = 80, https: useHttps = false, user, password, timeoutMs = 8000 }) {
  if (!host) return { ok: false, error: 'Host is empty' };
  if (!user) return { ok: false, error: 'User is empty' };
  const o = { host, port: parseInt(port, 10) || 80, https: !!useHttps, timeoutMs };
  try {
    let verified = false;
    for (const p of PROTECTED) {
      const r = await get(o, p, user, password || '');
      if (r.noDigest) return { ok: false, error: '401 without Digest challenge - is this a Hikvision device?' };
      if (r.challenged && r.status === 401) return { ok: false, error: 'Login failed (401): wrong user or password' };
      if (r.challenged && r.status === 200) { verified = true; break; }
      if (r.challenged && r.status === 403) return { ok: false, error: 'Login accepted but access denied (403): the user lacks permission' };
      // open (no login asked) or not supported on this firmware: try the next endpoint
    }
    if (!verified) {
      return { ok: false, error: 'Could not verify the login: the device did not ask for credentials on any checked endpoint' };
    }
    const info = await get(o, '/ISAPI/System/deviceInfo', user, password || '');
    return { ok: true, model: tag(info.body, 'model'), name: tag(info.body, 'deviceName'),
             firmware: tag(info.body, 'firmwareVersion'), serial: tag(info.body, 'serialNumber') };
  } catch (e) {
    return { ok: false, error: e.code === 'ECONNREFUSED' ? 'Connection refused (wrong port?)'
      : e.code === 'ENOTFOUND' ? 'Host not found' : e.message };
  }
}

module.exports = { testConnection };
