#!/usr/bin/env node
'use strict';
// Step-by-step helper for the intercom's HTTP event push host (ISAPI httpHosts/1).
//   node lib/push-host.js show                     print the current setting (read-only)
//   node lib/push-host.js set [--ip=A --listen=8099 --url=/hik]   point it at this PC (CHANGES the intercom setting)
//   node lib/push-host.js clear                    back to "empty" (0.0.0.0, port 80, no url)
// Credentials: HIK_HOST / HIK_USER / HIK_PASS in the environment. options: --port=80 --https
const os = require('os');
const { request } = require('./commands');

const args = process.argv.slice(2);
const cmd = args.find((a) => !a.startsWith('--')) || 'show';
const flag = (n) => args.includes(`--${n}`);
const opt = (n, d) => { const a = args.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
const host = process.env.HIK_HOST; const user = process.env.HIK_USER; const password = process.env.HIK_PASS;
if (!host || !user || password === undefined) { console.error('Set HIK_HOST, HIK_USER and HIK_PASS in your own terminal first.'); process.exit(2); }
const o = { host, port: parseInt(opt('port', '80'), 10), https: flag('https'), user, password, timeoutMs: 8000 };
const PATH = '/ISAPI/Event/notification/httpHosts/1';

function myAddress() {
  if (opt('ip')) return opt('ip');
  const prefix = host.split('.').slice(0, 3).join('.') + '.';
  const all = [].concat(...Object.values(os.networkInterfaces())).filter((i) => i.family === 'IPv4' && !i.internal);
  return ((all.find((i) => i.address.startsWith(prefix)) || all[0]) || {}).address;
}
const hostXml = (ip, port, url) => '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<HttpHostNotification version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema">' +
  `<id>1</id><url>${url}</url><protocolType>${opt('protocol', 'HTTP')}</protocolType><parameterFormatType>${opt('format', 'XML')}</parameterFormatType>` +
  `<addressingFormatType>ipaddress</addressingFormatType><ipAddress>${ip}</ipAddress><portNo>${port}</portNo>` +
  `<httpAuthenticationMethod>${opt('auth', 'none')}</httpAuthenticationMethod></HttpHostNotification>`;
const one = (s) => String(s).replace(/\s+/g, ' ').trim();

async function show(title) {
  const r = await request(o, 'GET', PATH, '', null);
  console.log(`${title}: GET ${PATH} -> HTTP ${r.status}\n${one(r.body).slice(0, 700)}`);
}

(async () => {
  if (cmd === 'show') return show('current setting');
  if (cmd !== 'set' && cmd !== 'clear') { console.error('use: show | set | clear'); process.exit(2); }
  const ip = cmd === 'set' ? myAddress() : '0.0.0.0';
  if (!ip) { console.error('cannot work out this PC\'s address: pass --ip='); process.exit(2); }
  const port = cmd === 'set' ? opt('listen', '8099') : '80';
  const url = cmd === 'set' ? opt('url', '/hik') : '';
  await show('before');
  const r = await request(o, 'PUT', PATH, hostXml(ip, port, url), 'application/xml');
  console.log(`\nPUT ${PATH} (${ip}:${port}${url}) -> HTTP ${r.status}\n${one(r.body).slice(0, 300)}\n`);
  await show('after');
})().catch((e) => { console.error(e.message); process.exit(1); });
