'use strict';
// One-shot digest-authenticated GET /ISAPI/System/deviceInfo with a hard timeout.
// Does NOT use the device's single alertStream slot, so it is safe to run while connected.
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');

function get(o, auth) {
  return new Promise((resolve, reject) => {
    const lib = o.https ? https : http;
    const req = lib.request({
      host: o.host, port: o.port, path: o.path, method: 'GET',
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

const tag = (x, n) => { const m = new RegExp(`<${n}>([^<]*)</${n}>`, 'i').exec(x); return m ? m[1] : null; };

async function testConnection({ host, port = 80, https: useHttps = false, user, password, timeoutMs = 8000 }) {
  if (!host) return { ok: false, error: 'Host is empty' };
  const o = { host, port: parseInt(port, 10) || 80, https: !!useHttps, path: '/ISAPI/System/deviceInfo', timeoutMs };
  try {
    let r = await get(o, null);
    if (r.status === 401) {
      const ch = {};
      (r.headers['www-authenticate'] || '').replace(/(\w+)=(?:"([^"]*)"|([^\s,]+))/g, (_, k, q, u) => (ch[k] = q !== undefined ? q : u));
      if (!ch.nonce) return { ok: false, error: '401 without Digest challenge - is this a Hikvision device?' };
      r = await get(o, digest(ch, user || '', password || '', 'GET', o.path));
      if (r.status === 401) return { ok: false, error: 'Login failed (401): wrong user or password' };
    }
    if (r.status !== 200) return { ok: false, error: `HTTP ${r.status}: ${(tag(r.body, 'errorMsg') || r.body).toString().slice(0, 200)}` };
    return { ok: true, model: tag(r.body, 'model'), name: tag(r.body, 'deviceName'),
             firmware: tag(r.body, 'firmwareVersion'), serial: tag(r.body, 'serialNumber') };
  } catch (e) {
    return { ok: false, error: e.code === 'ECONNREFUSED' ? 'Connection refused (wrong port?)' : e.message };
  }
}

module.exports = { testConnection };
