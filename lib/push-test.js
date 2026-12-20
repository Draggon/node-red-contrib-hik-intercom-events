#!/usr/bin/env node
'use strict';
// Try HTTP event push (ISAPI httpHosts) from this PC. It
//   1. reads the intercom's current httpHosts/1 setting and remembers it,
//   2. starts a small listener on this PC,
//   3. points httpHosts/1 at this PC (this CHANGES the intercom's settings, temporarily),
//   4. prints every notification that arrives, for --seconds (default 120),
//   5. ALWAYS restores the saved setting on exit (also on Ctrl+C).
// Credentials come from the environment, never the command line.
//
//   HIK_HOST=192.168.0.21 HIK_USER=admin HIK_PASS=... node lib/push-test.js
//   options: --port=80 --https --listen=8099 --seconds=120 --ip=<this PC's address, if auto-detection is wrong>
//
// Windows may ask to allow Node.js through the firewall: allow it on the private network, or the intercom cannot reach this PC.
const http = require('http');
const os = require('os');
const { request } = require('./commands');

const args = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);
const opt = (n, d) => { const a = args.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };

const host = process.env.HIK_HOST; const user = process.env.HIK_USER; const password = process.env.HIK_PASS;
if (!host || !user || password === undefined) {
  console.error('Set HIK_HOST, HIK_USER and HIK_PASS in your own terminal first (see lib/probe.js).');
  process.exit(2);
}
const o = { host, port: parseInt(opt('port', '80'), 10), https: flag('https'), user, password, timeoutMs: 8000 };
const listenPort = parseInt(opt('listen', '8099'), 10);
const seconds = parseInt(opt('seconds', '120'), 10);
const PATH = '/ISAPI/Event/notification/httpHosts/1';
const ts = () => new Date().toISOString().slice(11, 19);

function myAddress() {
  if (opt('ip')) return opt('ip');
  const prefix = host.split('.').slice(0, 3).join('.') + '.';
  const all = [].concat(...Object.values(os.networkInterfaces())).filter((i) => i.family === 'IPv4' && !i.internal);
  const same = all.find((i) => i.address.startsWith(prefix));
  return (same || all[0] || {}).address;
}

const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
const hostXml = (ip, port, url) => '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<HttpHostNotification version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema">' +
  `<id>1</id><url>${xmlEsc(url)}</url><protocolType>HTTP</protocolType><parameterFormatType>XML</parameterFormatType>` +
  `<addressingFormatType>ipaddress</addressingFormatType><ipAddress>${ip}</ipAddress><portNo>${port}</portNo>` +
  '<httpAuthenticationMethod>none</httpAuthenticationMethod></HttpHostNotification>';

const tag = (s, n) => { const m = new RegExp(`<${n}[^>]*>([^<]*)</${n}>`, 'i').exec(s); return m ? m[1].trim() : null; };

function summarise(buf, contentType) {
  // Split a multipart body on its boundary (if any) and print the text parts; skip pictures.
  const bm = /boundary="?([^";]+)"?/i.exec(contentType || '');
  const parts = bm ? buf.toString('latin1').split('--' + bm[1]).map((p) => Buffer.from(p, 'latin1')) : [buf];
  let n = 0;
  for (const p of parts) {
    const s = p.toString('utf8');
    const i = s.search(/\r?\n\r?\n/);
    const head = bm && i >= 0 ? s.slice(0, i) : '';
    const body = (bm && i >= 0 ? s.slice(i) : s).trim();
    if (!body || body === '--' || /content-type:\s*image\//i.test(head)) { if (/image\//i.test(head)) console.log('   (picture part skipped)'); continue; }
    n++;
    const major = tag(body, 'majorEventType') || (/"majorEventType"\s*:\s*(\d+)/.exec(body) || [])[1];
    const minor = tag(body, 'subEventType') || (/"subEventType"\s*:\s*(\d+)/.exec(body) || [])[1];
    const type = tag(body, 'eventType') || (/"eventType"\s*:\s*"([^"]+)"/.exec(body) || [])[1];
    console.log(`   eventType=${type} major=${major} minor=${minor}`);
    console.log('   ' + body.replace(/\s+/g, ' ').slice(0, 700));
  }
  if (!n) console.log('   (no text part)');
}

(async () => {
  const ip = myAddress();
  if (!ip) { console.error('Could not work out this PC\'s address: pass --ip=<address>'); process.exit(2); }

  const saved = await request(o, 'GET', PATH, '', null);
  if (saved.status < 200 || saved.status >= 300) { console.error(`cannot read the current setting (HTTP ${saved.status}); nothing was changed`); process.exit(1); }
  console.log(`current setting saved (${saved.body.replace(/\s+/g, ' ').slice(0, 200)}...)`);

  let restored = false; let server;
  async function restore(code) {
    if (restored) return; restored = true;
    try { if (server) server.close(); } catch (e) { /* ignore */ }
    try {
      const r = await request(o, 'PUT', PATH, saved.body.replace(/<\?xml[^>]*\?>\s*/, '<?xml version="1.0" encoding="UTF-8"?>\n'), 'application/xml');
      console.log(r.status >= 200 && r.status < 300 ? '\noriginal setting restored.' : `\nCOULD NOT RESTORE (HTTP ${r.status}): put it back in the web UI (network advanced settings, HTTP listening): was ${saved.body.replace(/\s+/g, ' ').slice(0, 300)}`);
    } catch (e) { console.log(`\nCOULD NOT RESTORE (${e.message}): put it back in the web UI.`); }
    process.exit(code || 0);
  }
  process.on('SIGINT', () => restore(0));

  server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const buf = Buffer.concat(chunks);
      console.log(`${ts()}  ${req.method} ${req.url} from ${req.socket.remoteAddress}  ${req.headers['content-type'] || ''}  ${buf.length}B`);
      summarise(buf, req.headers['content-type']);
      res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('OK');
    });
  });
  server.on('error', (e) => { console.error(`listener failed: ${e.message}`); restore(1); });
  await new Promise((r) => server.listen(listenPort, '0.0.0.0', r));
  console.log(`listening on ${ip}:${listenPort}`);

  const put = await request(o, 'PUT', PATH, hostXml(ip, listenPort, '/hik'), 'application/xml');
  console.log(`PUT ${PATH} -> HTTP ${put.status} ${put.status >= 200 && put.status < 300 ? '(host added)' : put.body.replace(/\s+/g, ' ').slice(0, 300)}`);
  if (put.status < 200 || put.status >= 300) return restore(1);

  // Ask the device to send a test notification (may be unsupported: that is fine).
  try {
    const t = await request(o, 'POST', PATH + '/test', hostXml(ip, listenPort, '/hik'), 'application/xml');
    console.log(`POST ${PATH}/test -> HTTP ${t.status} ${t.status >= 200 && t.status < 300 ? '(test notification requested)' : t.body.replace(/\s+/g, ' ').slice(0, 200)}`);
  } catch (e) { console.log(`test request failed: ${e.message}`); }

  console.log(`\nNow enter the PIN, leave the door open ~30 s and close it. Watching for ${seconds} s (Ctrl+C to stop early)...\n`);
  setTimeout(() => restore(0), seconds * 1000);
})().catch((e) => { console.error(e.message); process.exit(1); });
