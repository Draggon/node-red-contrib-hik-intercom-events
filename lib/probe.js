#!/usr/bin/env node
'use strict';
// Read-only check of what the intercom's VideoIntercom API supports. Sends GET requests only:
// nothing is unlocked, rejected or changed. Credentials come from the environment, never the command line.
//
//   HIK_HOST=192.168.0.21 HIK_USER=admin HIK_PASS=... node lib/probe.js            capabilities + one call-status reading
//   HIK_HOST=... node lib/probe.js --watch                                        also poll the call status every second
//                                                                                 (press the call button / answer / hang up)
//   HIK_HOST=... node lib/probe.js --events                                       only check HTTP event push (httpHosts)
//   HIK_HOST=... node lib/probe.js --acs                                          can the device's event log be read? (newest entries, last hour)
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
  if (flag('acs')) {
    // Can the device's event LOG be searched through the API? This is a search (POST, but it only reads):
    // it returns the newest entries, the same data as the web UI's event table. Nothing is changed.
    const pad = (n) => String(n).padStart(2, '0');
    const iso = (d) => { const off = -d.getTimezoneOffset(); const a = Math.abs(off);
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${off < 0 ? '-' : '+'}${pad(Math.floor(a / 60))}:${pad(a % 60)}`; };
    const now = new Date();
    const body = JSON.stringify({ AcsEventCond: { searchID: 'probe1', searchResultPosition: 0, maxResults: parseInt(opt('max', '5'), 10),
      major: 0, minor: 0, startTime: iso(new Date(now.getTime() - 3600e3)), endTime: iso(new Date(now.getTime() + 3600e3)) } });
    for (const p of ['/ISAPI/AccessControl/AcsEvent/capabilities?format=json', '/ISAPI/AccessControl/AcsEvent?format=json']) {
      let r;
      try { r = p.includes('capabilities') ? await get(p) : await (async () => { const x = await request(o, 'POST', p, body, 'application/json'); return { path: p + '  (search, last hour)', status: x.status, body: x.body }; })(); }
      catch (e) { r = { path: p, status: 0, body: e.message }; }
      show(r);
    }
    console.log('\nThe output contains names and employee IDs from your event log: check it before pasting it anywhere.');
    return;
  }
  if (flag('events')) {
    // Is HTTP event push (the alternative to alertStream) available? GET only; nothing is changed.
    for (const p of ['/ISAPI/Event/notification/httpHosts',
                     '/ISAPI/Event/notification/httpHosts/capabilities',
                     '/ISAPI/Event/notification/httpHosts/1']) show(await get(p));
    console.log('\nCheck the output for host names, addresses or user names before pasting it anywhere.');
    return;
  }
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
