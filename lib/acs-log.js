'use strict';
// Reads the intercom's own event LOG (POST /ISAPI/AccessControl/AcsEvent?format=json, a read-only search).
// Why: the live alertStream of the DS-KV6124 only pushes some events (door lock open, door alarms); the
// authentication events (PIN, card, wrong PIN, unlocking record, door contact, door closed) exist only in the log.
// Log entries carry no serial number, so they are told apart by (time, codes, person, door), with a count:
// every log entry is sent once (events the stream also delivered are sent from the log too, with source 'log').
const { request } = require('./commands');

const pad = (n) => String(n).padStart(2, '0');
const fmtDevice = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
function isoLocal(d) {
  const off = -d.getTimezoneOffset(); const a = Math.abs(off);
  return `${fmtDevice(d).replace(' ', 'T')}${off < 0 ? '-' : '+'}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}
// The log time has no zone ("2026-12-20 22:10:10"): the device's local time, read as this machine's local time.
function parseDeviceTime(s) {
  const m = /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d):(\d\d)/.exec(String(s || ''));
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null;
}
const isoWithZone = (d) => isoLocal(d);

// One search, following "MORE" up to maxPages pages. Returns { ok, entries, unsupported, error }.
async function searchLog(o, from, to, maxPages = 5, logger) {
  const entries = [];
  const debug = (m) => { if (logger) logger.debug(m); };
  let pos = 0;
  for (let page = 0; page < maxPages; page++) {
    const body = JSON.stringify({ AcsEventCond: { searchID: '1', searchResultPosition: pos, maxResults: 30,
      major: 0, minor: 0, startTime: isoWithZone(from), endTime: isoWithZone(to) } });
    debug(`log search: POST /ISAPI/AccessControl/AcsEvent from ${isoWithZone(from)} to ${isoWithZone(to)}, position ${pos}`);
    const r = await request(o, 'POST', '/ISAPI/AccessControl/AcsEvent?format=json', body, 'application/json');
    if (r.status === 404 || r.status === 501) { debug(`log search: HTTP ${r.status} (not supported)`); return { ok: false, unsupported: true, error: `HTTP ${r.status}` }; }
    if (r.status < 200 || r.status >= 300) { debug(`log search: HTTP ${r.status}`); return { ok: false, error: `HTTP ${r.status}: ${r.body.replace(/\s+/g, ' ').slice(0, 160)}` }; }
    let j;
    try { j = JSON.parse(r.body).AcsEvent || {}; } catch (e) { debug('log search: answer is not JSON'); return { ok: false, error: `unreadable answer: ${r.body.slice(0, 120)}` }; }
    const list = Array.isArray(j.InfoList) ? j.InfoList : [];
    debug(`log search: HTTP ${r.status}, ${list.length} entries (${j.responseStatusStrg || 'no status'})`);
    entries.push(...list);
    if (j.responseStatusStrg !== 'MORE' || !list.length) break;
    pos += list.length;
  }
  return { ok: true, entries };
}

class LogReader {
  // opts: { o: connection (host, port, https, user, password, timeoutMs), logger, intervalMs, onEvent(evt),
  //         afterEventOnly (check the log only after a live stream event, not periodically), settleMs, now() }
  constructor(opts) {
    this.o = opts.o; this.logger = opts.logger; this.onEvent = opts.onEvent;
    this.intervalMs = Math.max(1000, opts.intervalMs || 3000);
    this.settleMs = opts.settleMs === undefined ? 0 : opts.settleMs;
    this.afterEventOnly = !!opts.afterEventOnly; this.followUps = 0;
    this.now = opts.now || (() => Date.now());
    this.seen = new Map();        // log entry key -> { n, t } how many of this entry were handled
    this.primed = false; this.fails = 0; this.stopped = true; this.timer = null; this.running = false;
  }
  start() {
    if (!this.stopped) return;
    this.stopped = false; this.primed = false; this.fails = 0;
    this.logger.info(this.afterEventOnly ? 'event log reading on: checking the device log after each live event'
      : `event log reading on: checking the device log every ${this.intervalMs} ms`);
    this._schedule(0);
  }
  stop() { this.stopped = true; clearTimeout(this.timer); this.timer = null; }
  _schedule(ms) { if (this.stopped) return; clearTimeout(this.timer); this.timer = setTimeout(() => this._tick(), ms); }

  // A live event from the stream. In "after event" mode this triggers a log check (soon, and once more a few
  // seconds later for entries the device writes slightly after the event). Otherwise it does nothing.
  noteStream(evt) {
    const a = evt && evt.raw && evt.raw.AccessControllerEvent;
    if (!a || !this.afterEventOnly) return;
    this.logger.debug(`live event ${a.majorEventType}:${a.subEventType} => checking the device log in 0.5 s`);
    this.followUps = 1;
    this._schedule(500);
  }

  async _tick() {
    if (this.stopped || this.running) return;
    this.running = true;
    let delay = this.intervalMs;
    try {
      const r = await this.poll();
      if (this.stopped) return;
      if (r.unsupported) { this.logger.warn(`event log reading stopped: the device does not offer the log search (${r.error})`); this.stopped = true; return; }
      if (!r.ok) throw new Error(r.error);
      if (this.fails) { this.logger.info('event log check recovered'); this.fails = 0; }
    } catch (e) {
      if (this.stopped) return;
      this.fails++;
      const why = e.code === 'ECONNREFUSED' ? 'connection refused' : e.message;
      delay = this.fails < 2 ? this.intervalMs : Math.min(30000, this.intervalMs * this.fails);
      if (this.fails === 1 || this.fails % 20 === 0) this.logger.warn(`event log check failed (${this.fails}x): ${why}`);
      else this.logger.debug(`event log check failed (${this.fails}x): ${why}; next try in ${delay} ms`);
    } finally { this.running = false; }
    if (this.afterEventOnly) {
      // no periodic checks: the baseline (retried until it works) and one follow-up after each event
      if (!this.primed) this._schedule(delay);
      else if (this.followUps > 0) { this.followUps--; this.logger.debug('follow-up check of the device log in 3 s'); this._schedule(3000); }
      return;
    }
    this._schedule(delay);
  }

  // One check. The first one only records what is already in the log (no replay of old entries).
  async poll() {
    const now = this.now();
    const r = await searchLog(this.o, new Date(now - 300e3), new Date(now + 3600e3), 5, this.logger);
    if (!r.ok) return r;
    const eligible = r.entries.filter((e) => { const t = parseDeviceTime(e.time); return t && t.getTime() <= now - this.settleMs; });
    const groups = new Map();
    for (const e of eligible) {
      const key = [e.time, e.major, e.minor, e.employeeNoString || '', e.cardNo || '', e.name || '', e.doorNo || ''].join('|');
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(e);
    }
    let sent = 0;
    for (const [key, list] of groups) {
      const done = (this.seen.get(key) || { n: 0 }).n;
      this.seen.set(key, { n: list.length, t: parseDeviceTime(list[0].time).getTime() });
      if (!this.primed) continue;
      for (let i = done; i < list.length; i++) {
        const e = list[i];
        this.logger.debug(`log entry sent: major=${e.major} minor=${e.minor} @${e.time}${e.name ? ' ' + e.name : ''}`);
        sent++;
        this.onEvent(this._toEvent(e));
      }
    }
    this.logger.debug(this.primed ? `log check: ${r.entries.length} entries in the last 5 min, ${sent} new, ${eligible.length - sent} already handled`
      : `log baseline: ${eligible.length} recent entries recorded, not replayed`);
    this.primed = true;
    // forget old bookkeeping (older than 10 minutes)
    for (const [k, v] of this.seen) if (v.t < now - 600e3) this.seen.delete(k);
    return { ok: true, sent };
  }

  _toEvent(e) {
    const t = parseDeviceTime(e.time);
    return {
      format: 'json', source: 'log', type: 'AccessControllerEvent', state: 'active', channel: 1,
      time: t ? isoLocal(t) : e.time, description: 'Access Controller Event (from the device log)',
      raw: { eventType: 'AccessControllerEvent', dateTime: t ? isoLocal(t) : e.time,
             AccessControllerEvent: Object.assign({ majorEventType: e.major, subEventType: e.minor }, {
               name: e.name, employeeNoString: e.employeeNoString, cardNo: e.cardNo, doorNo: e.doorNo }) },
    };
  }
}

module.exports = { LogReader, searchLog, parseDeviceTime };
