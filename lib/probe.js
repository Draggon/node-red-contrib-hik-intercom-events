#!/usr/bin/env node
'use strict';
// Read-only check of what the intercom's VideoIntercom API supports. Sends GET requests only:
// nothing is unlocked, rejected or changed. Credentials come from the environment, never the command line.
//
//   HIK_HOST=192.168.0.21 HIK_USER=admin HIK_PASS=... node lib/probe.js            capabilities + one call-status reading
//   HIK_HOST=... node lib/probe.js --watch                                        also poll the call status every second
//                                                                                 (press the call button / answer / hang up)
//   options: --port=80 --https --interval=1000
const { request } = require('./commands');

const args = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);
const opt = (n, d) => { const a = args.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };

const host = process.env.HIK_HOST; const user = process.env.HIK_USER; const password = process.env.HIK_PASS;
if (!host || !user || password === undefined) {
  console.error('Set the environment variables HIK_HOST, HIK_USER and HIK_PASS in your own terminal first, e.g. in PowerShell:\n' +
    '  $env:HIK_HOST = "192.168.0.21"; $env:HIK_USER = "admin"; $env:HIK_PASS = "<your password>"');
  process.exit(2);
}
const o = { host, port: parseInt(opt('port', '80'), 10), https: flag('https'), user, password, timeoutMs: 8000 };

const ts = () => new Date().toISOString().slice(11, 19);
const oneLine = (s) => String(s || '').replace(/\s+/g, ' ').trim();

async function get(path) {
  try {
    const r = await request(o, 'GET', path, '', null); // GET only: read-only by design
    return { path, status: r.status, body: r.body };
  } catch (e) {
    return { path, status: 0, body: e.code === 'ECONNREFUSED' ? 'connection refused' : e.message };
  }
}

function show(r) {
  const verdict = r.status >= 200 && r.status < 300 ? 'OK' : r.status === 0 ? 'NO ANSWER' : `HTTP ${r.status}`;
  console.log(`\n=== GET ${r.path}  ->  ${verdict}`);
  console.log(oneLine(r.body).slice(0, 1500) || '(empty)');
}

// Pull the call state out of the JSON ({"CallStatus":{"status":"idle"}}), or null.
function callState(body) {
  try { const j = JSON.parse(body); const c = j.CallStatus || j; return c.status || c.callStatus || null; } catch (e) { return null; }
}

(async () => {
  console.log(`probing ${host}:${o.port} as "${user}" (read-only)`);
  for (const p of ['/ISAPI/VideoIntercom/capabilities',
                   '/ISAPI/VideoIntercom/callStatus/capabilities?format=json',
                   '/ISAPI/VideoIntercom/callStatus?format=json']) show(await get(p));
  if (!flag('watch')) { console.log('\nTip: add --watch and press the call button to see whether the status changes.'); return; }

  const every = Math.max(250, parseInt(opt('interval', '1000'), 10) || 1000);
  console.log(`\nwatching call status every ${every} ms - press the call button, answer, hang up. Ctrl+C to stop.`);
  let last;
  for (;;) {
    const r = await get('/ISAPI/VideoIntercom/callStatus?format=json');
    const now = r.status >= 200 && r.status < 300 ? (callState(r.body) || `(unrecognised: ${oneLine(r.body).slice(0, 120)})`) : `error ${r.status}: ${oneLine(r.body).slice(0, 120)}`;
    if (now !== last) { console.log(`${ts()}  call status: ${now}`); last = now; }
    await new Promise((res) => setTimeout(res, every));
  }
})();
