const codes = require('../lib/codes');

module.exports = function (RED) {
  function HikEventsNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;
    const srv = RED.nodes.getNode(config.server);
    if (!srv) { node.status({ fill: 'red', shape: 'ring', text: 'no server' }); return; }

    const onState = (s) => node.status(
      s === 'connected' ? { fill: 'green', shape: 'dot', text: 'connected' }
      : s === 'disabled' ? { fill: 'grey', shape: 'ring', text: 'disabled' }
      : { fill: 'red', shape: 'ring', text: 'disconnected' });

    const onEvent = (e) => {
      if (config.ignoreKeepalive && (e.type === 'videoloss' || e.type === 'heartBeat')) return;
      const ace = e.raw && e.raw.AccessControllerEvent;
      const major = ace ? ace.majorEventType : null;
      const sub = ace ? ace.subEventType : null;
      const known = ace ? codes[`${major}:${sub}`] : null;
      const action = ace ? (known ? known.action : `unknown_${major}_${sub}`) : (e.type || 'unknown');
      const label = known ? known.label : null;
      const msg = {
        topic: action,
        payload: { action, label, device: srv.name || srv.host, eventType: e.type, state: e.state,
                   channel: e.channel, time: e.time, majorEventType: major, subEventType: sub, raw: e.raw },
      };
      // output 1: every live event, output 2: valid PIN only
      node.send([msg, action === 'validPin' ? RED.util.cloneMessage(msg) : null]);
    };

    node.toggle = () => srv.setEnabled(!srv.enabled);
    srv.subscribe(onEvent, onState);
    node.on('close', (done) => { srv.unsubscribe(onEvent, onState); done(); });
  }
  RED.nodes.registerType('hik-intercom-events', HikEventsNode);
};
