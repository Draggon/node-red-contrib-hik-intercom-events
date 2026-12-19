const { HikEvents } = require('../lib/hik-events');
const codes = require('../lib/codes');

module.exports = function (RED) {
  function HikEventsNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;
    const srv = RED.nodes.getNode(config.server);
    if (!srv) { node.status({ fill: 'red', shape: 'ring', text: 'no server' }); return; }

    const hik = new HikEvents({
      host: srv.host, port: srv.port, https: srv.https,
      user: srv.credentials.user, password: srv.credentials.password,
      maxAgeSec: srv.maxAgeSec,
    });

    hik.on('connected', () => node.status({ fill: 'green', shape: 'dot', text: 'connected' }));
    hik.on('disconnected', () => node.status({ fill: 'red', shape: 'ring', text: 'disconnected' }));
    hik.on('error', (e) => node.warn(e.message));

    hik.on('event', (e) => {
      if (config.ignoreKeepalive && (e.type === 'videoloss' || e.type === 'heartBeat')) return;
      const ace = e.raw && e.raw.AccessControllerEvent;
      const major = ace ? ace.majorEventType : null;
      const sub = ace ? ace.subEventType : null;
      const action = ace ? (codes[`${major}:${sub}`] || `unknown_${major}_${sub}`) : (e.type || 'unknown');
      const msg = {
        topic: action,
        payload: { action, eventType: e.type, state: e.state, channel: e.channel, time: e.time,
                   majorEventType: major, subEventType: sub, raw: e.raw },
      };
      // output 1: every live event, output 2: valid PIN only
      node.send([msg, action === 'validPin' ? RED.util.cloneMessage(msg) : null]);
    });

    hik.start();
    node.on('close', (done) => { hik.stop(); done(); });
  }
  RED.nodes.registerType('hik-intercom-events', HikEventsNode);
};
