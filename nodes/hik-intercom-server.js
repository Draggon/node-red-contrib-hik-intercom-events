const { EventEmitter } = require('events');
const { HikEvents } = require('../lib/hik-events');
const { testConnection } = require('../lib/device-test');
const { createLogger } = require('../lib/logger');
const commands = require('../lib/commands');
const { LogReader } = require('../lib/acs-log');

module.exports = function (RED) {
  function HikServer(config) {
    RED.nodes.createNode(this, config);
    const node = this;
    node.host = config.host;
    node.port = parseInt(config.port, 10) || 80;
    node.https = !!config.https;
    node.maxAgeSec = config.maxAgeSec === '' || config.maxAgeSec === undefined ? 60 : parseInt(config.maxAgeSec, 10);
    // 'enabled' is the checkbox. 'disabled' is the legacy flag of flows saved before 0.2.1: while it is
    // still true the node stays disabled (the editor fills 'enabled' with its default, so it can't win).
    node.enabled = config.disabled === true ? false : (config.enabled !== undefined ? !!config.enabled : true);
    node.detectCalls = config.detectCalls === undefined ? true : !!config.detectCalls;
    node.callPollMs = Math.max(300, parseInt(config.callPollMs, 10) || 1000);
    node.readLog = config.readLog === undefined ? true : !!config.readLog;
    node.logAfterEvent = !!config.logAfterEvent;
    node.logPollMs =Math.max(1000, parseInt(config.logPollMs, 10) || 3000);

    // Leveled logging (off < error < warn < info < debug). Info and debug lines go to the
    // Node-RED console via node.log, so they are visible whatever Node-RED's own log level is.
    // Errors and warnings also show in the Debug sidebar. Credentials are never logged.
    node.logger = createLogger(config.logLevel || 'warn', (level, msg) => {
      if (level === 'error') node.error(msg);
      else if (level === 'warn') node.warn(msg);
      else node.log(`[${level}] ${msg}`);
    });
    node.logger.info(`configured for ${node.host}:${node.port}${node.https ? ' (https)' : ''}, ` +
      `log level ${node.logger.level}, ${node.enabled ? 'enabled' : 'DISABLED (will not connect)'}`);

    // The device allows only ONE alertStream subscriber, so this config node owns
    // the single connection and fans events out to all event nodes using it.
    const bus = new EventEmitter();
    bus.setMaxListeners(0);
    let hik = null;
    node.state = node.enabled ? 'disconnected' : 'disabled';

    const setState = (s) => {
      if (s !== node.state) node.logger.debug(`state ${node.state} -> ${s}`);
      node.state = s; bus.emit('state', s);
    };

    // ---- call detection: poll /ISAPI/VideoIntercom/callStatus (idle | ring | onCall) ----
    // The call button is a SIP call that the alertStream does not report, so it is polled.
    // Transitions become events: idle->ring "ring", ->onCall "callAnswered",
    // onCall->idle "callEnded", ring->idle "callMissed". The first reading is only a baseline.
    const CALL_LABEL = { ring: 'Call: ringing', callAnswered: 'Call: answered', callEnded: 'Call: ended', callMissed: 'Call: missed (not answered)' };
    let poll = null;
    const connInfo = () => ({ host: node.host, port: node.port, https: node.https, timeoutMs: 5000,
                              user: node.credentials.user, password: node.credentials.password });
    function startPolling() {
      if (poll) return;
      if (!node.enabled || !node.detectCalls) { node.logger.debug(`call detection not started (${!node.enabled ? 'server disabled' : 'switched off in the settings'})`); return; }
      const p = poll = { stopped: false, timer: null, last: null, fails: 0 };
      node.logger.info(`call detection on: checking the call status every ${node.callPollMs} ms`);
      const tick = async () => {
        if (p.stopped) return;
        let delay = node.callPollMs;
        try {
          const r = await commands.getCallStatus(connInfo());
          if (p.stopped) return;
          if (r.unsupported) {
            node.logger.warn(`call detection stopped: the device does not offer the call status (${r.error})`);
            stopPolling(); return;
          }
          if (!r.ok) throw new Error(r.error);
          if (p.fails) { node.logger.info('call status check recovered'); p.fails = 0; }
          onCallStatus(p, r.status);
        } catch (e) {
          if (p.stopped) return;
          p.fails++;
          const why = e.code === 'ECONNREFUSED' ? 'connection refused' : e.message;
          // one hiccup is retried at the normal pace (a short ring must not be missed); repeated failures back off
          delay = p.fails < 2 ? node.callPollMs : Math.min(30000, node.callPollMs * p.fails);
          if (p.fails === 1 || p.fails % 20 === 0) node.logger.warn(`call status check failed (${p.fails}x): ${why}`);
          else node.logger.debug(`call status check failed (${p.fails}x): ${why}; next try in ${delay} ms`);
        }
        if (!p.stopped) p.timer = setTimeout(tick, delay);
      };
      tick();
    }
    function stopPolling() {
      if (!poll) return;
      poll.stopped = true; clearTimeout(poll.timer); poll = null;
      node.logger.debug('call detection stopped');
    }
    function onCallStatus(p, status) {
      if (p.last === null) { p.last = status; node.logger.debug(`call status baseline: ${status}`); return; }
      if (status === p.last) return;
      const prev = p.last; p.last = status;
      let action = null;
      if (status === 'ring') action = 'ring';
      else if (status === 'onCall') action = 'callAnswered';
      else if (status === 'idle') action = prev === 'ring' ? 'callMissed' : 'callEnded';
      node.logger.debug(`call status ${prev} -> ${status}${action ? ' => ' + action : ' (not mapped)'}`);
      if (action) bus.emit('call', { action, label: CALL_LABEL[action], status, previous: prev, time: new Date().toISOString() });
    }

    // ---- event log reading: the stream only pushes some events (not PIN / card / wrong PIN / door contact),
    // the rest is in the device's log, which is searched read-only and merged into the same output.
    let logReader = null;
    function startLogReader() {
      if (logReader) return;
      if (!node.enabled || !node.readLog) { node.logger.debug(`event log reading not started (${!node.enabled ? 'server disabled' : 'switched off in the settings'})`); return; }
      logReader = new LogReader({ o: connInfo(), logger: node.logger, intervalMs: node.logPollMs, afterEventOnly: node.logAfterEvent, onEvent: (e) => bus.emit('event', e) });
      logReader.start();
    }
    function stopLogReader() {
      if (!logReader) return;
      logReader.stop(); logReader = null;
      node.logger.debug('event log reading stopped');
    }

    function open() {
      startPolling();
      startLogReader();
      if (hik || !node.enabled) return;
      node.logger.info(`opening event stream to ${node.host}:${node.port}`);
      hik = new HikEvents({
        host: node.host, port: node.port, https: node.https,
        user: node.credentials.user, password: node.credentials.password,
        maxAgeSec: node.maxAgeSec, logger: node.logger,
      });
      hik.on('connected', () => setState('connected'));
      hik.on('disconnected', () => setState('disconnected'));
      hik.on('event', (e) => { bus.emit('event', e); if (logReader) logReader.noteStream(e); });
      hik.start();
    }
    function close() {
      stopPolling();
      stopLogReader();
      if (hik) { node.logger.info('closing event stream'); hik.stop(); hik = null; }
    }

    node.subscribe = (onEvent, onState, onCall) => {
      bus.on('event', onEvent);
      bus.on('state', onState);
      if (onCall) bus.on('call', onCall);
      node.logger.debug(`event node subscribed (${bus.listenerCount('event')} total)`);
      open();
      onState(node.state);
    };
    node.unsubscribe = (onEvent, onState, onCall) => {
      bus.removeListener('event', onEvent);
      bus.removeListener('state', onState);
      if (onCall) bus.removeListener('call', onCall);
      node.logger.debug(`event node unsubscribed (${bus.listenerCount('event')} left)`);
      if (bus.listenerCount('event') === 0) { close(); if (node.enabled) node.state = 'disconnected'; }
    };
    // Runtime on/off without redeploy (button on the event node). Frees the device's
    // single stream slot so that another client (e.g. a PC) can connect.
    node.setEnabled = (on) => {
      node.enabled = !!on;
      node.logger.info(node.enabled ? 'enabled from the editor button: connecting' : 'disabled from the editor button: disconnecting');
      if (node.enabled) { setState('disconnected'); if (bus.listenerCount('event') > 0) open(); }
      else { close(); setState('disabled'); }
      return node.enabled;
    };
    // Commands to the intercom (open door, hang up, capabilities). Refused while the server is disabled.
    node.command = async (name, arg) => {
      if (!node.enabled) return { ok: false, error: 'server is disabled (enable it to send commands)' };
      const o = { host: node.host, port: node.port, https: node.https, timeoutMs: 8000,
                  user: node.credentials.user, password: node.credentials.password };
      node.logger.info(`command ${name}${arg !== undefined ? ' ' + arg : ''} -> ${node.host}:${node.port}`);
      try {
        const r = name === 'openDoor' ? await commands.openDoor(o, arg)
          : name === 'capabilities' ? await commands.getCapabilities(o)
          : await commands.hangUp(o);
        node.logger.debug(`command ${name} result: ${JSON.stringify(r).slice(0, 400)}`);
        if (r.ok) node.logger.info(`command ${name} accepted${r.via ? ' via ' + r.via : ''}`);
        else node.logger.error(`command ${name} failed: ${r.error}`);
        return r;
      } catch (e) {
        node.logger.error(`command ${name} failed: ${e.code === 'ECONNREFUSED' ? 'connection refused' : e.message}`);
        return { ok: false, error: e.message };
      }
    };
    node.on('close', (done) => { close(); done(); });
  }
  RED.nodes.registerType('hik-intercom-server', HikServer, {
    credentials: { user: { type: 'text' }, password: { type: 'password' } },
  });

  // "Test connection" button on the config dialog. Short-lived request with a timeout;
  // never touches the alertStream slot.
  RED.httpAdmin.post('/hik-intercom/test', RED.auth.needsPermission('hik-intercom-server.write'), async (req, res) => {
    try {
      const b = req.body || {};
      let { user, password } = b;
      // '__PWRD__' = Node-RED placeholder for an already-stored password
      if (b.id && (!password || password === '__PWRD__')) {
        const saved = RED.nodes.getCredentials(b.id) || {};
        password = saved.password;
        if (!user) user = saved.user;
      }
      const r = await testConnection({ host: b.host, port: b.port, https: b.https, user, password });
      RED.log.info(`[hik-intercom] test connection to ${b.host}:${b.port || 80} as "${user || ''}": ${r.ok ? 'ok' : 'failed - ' + r.error}`);
      res.json(r);
    } catch (e) {
      RED.log.warn(`[hik-intercom] test connection crashed: ${e.message}`);
      res.json({ ok: false, error: e.message });
    }
  });

  // Button on the event node: toggle connection on/off.
  RED.httpAdmin.post('/hik-intercom/toggle/:id', RED.auth.needsPermission('hik-intercom-events.write'), (req, res) => {
    const n = RED.nodes.getNode(req.params.id);
    if (!n || !n.toggle) return res.status(404).json({ error: 'node not deployed' });
    res.json({ enabled: n.toggle() });
  });
};
