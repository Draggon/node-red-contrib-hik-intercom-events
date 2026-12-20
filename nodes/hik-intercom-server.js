const { EventEmitter } = require('events');
const { HikEvents } = require('../lib/hik-events');
const { testConnection } = require('../lib/device-test');

module.exports = function (RED) {
  function HikServer(config) {
    RED.nodes.createNode(this, config);
    const node = this;
    node.host = config.host;
    node.port = parseInt(config.port, 10) || 80;
    node.https = !!config.https;
    node.maxAgeSec = config.maxAgeSec === '' || config.maxAgeSec === undefined ? 60 : parseInt(config.maxAgeSec, 10);
    node.enabled = !config.disabled;

    // The device allows only ONE alertStream subscriber, so this config node owns
    // the single connection and fans events out to all event nodes using it.
    const bus = new EventEmitter();
    bus.setMaxListeners(0);
    let hik = null;
    node.state = node.enabled ? 'disconnected' : 'disabled';

    const setState = (s) => { node.state = s; bus.emit('state', s); };

    function open() {
      if (hik || !node.enabled) return;
      hik = new HikEvents({
        host: node.host, port: node.port, https: node.https,
        user: node.credentials.user, password: node.credentials.password,
        maxAgeSec: node.maxAgeSec,
      });
      hik.on('connected', () => setState('connected'));
      hik.on('disconnected', () => setState('disconnected'));
      hik.on('error', (e) => node.warn(e.message));
      hik.on('event', (e) => bus.emit('event', e));
      hik.start();
    }
    function close() { if (hik) { hik.stop(); hik = null; } }

    node.subscribe = (onEvent, onState) => {
      bus.on('event', onEvent);
      bus.on('state', onState);
      open();
      onState(node.state);
    };
    node.unsubscribe = (onEvent, onState) => {
      bus.removeListener('event', onEvent);
      bus.removeListener('state', onState);
      if (bus.listenerCount('event') === 0) { close(); if (node.enabled) node.state = 'disconnected'; }
    };
    // Runtime on/off without redeploy (button on the event node). Frees the device's
    // single stream slot so that another client (e.g. a PC) can connect.
    node.setEnabled = (on) => {
      node.enabled = !!on;
      if (node.enabled) { setState('disconnected'); if (bus.listenerCount('event') > 0) open(); }
      else { close(); setState('disabled'); }
      return node.enabled;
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
      res.json(await testConnection({ host: b.host, port: b.port, https: b.https, user, password }));
    } catch (e) {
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
