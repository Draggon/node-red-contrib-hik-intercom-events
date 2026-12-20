const codes = require('../lib/codes');
const { describe } = require('../lib/hik-events');

module.exports = function (RED) {
  function HikEventsNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;
    const srv = RED.nodes.getNode(config.server);
    if (!srv) { node.status({ fill: 'red', shape: 'ring', text: 'no server' }); node.warn('no Hikvision intercom server configured'); return; }
    const log = srv.logger;
    const seenUnknown = new Set();

    const onState = (s) => node.status(
      s === 'connected' ? { fill: 'green', shape: 'dot', text: 'connected' }
      : s === 'disabled' ? { fill: 'grey', shape: 'ring', text: 'disabled' }
      : { fill: 'red', shape: 'ring', text: 'disconnected' });

    const onEvent = (e) => {
      if (config.ignoreKeepalive && (e.type === 'videoloss' || e.type === 'heartBeat')) {
        log.debug(`ignored keep-alive: ${describe(e)}`);
        return;
      }
      const ace = e.raw && e.raw.AccessControllerEvent;
      const major = ace ? ace.majorEventType : null;
      const sub = ace ? ace.subEventType : null;
      const known = ace ? codes[`${major}:${sub}`] : null;
      const action = ace ? (known ? known.action : `unknown_${major}_${sub}`) : (e.type || 'unknown');
      const label = known ? known.label : null;
      if (ace && !known && !seenUnknown.has(`${major}:${sub}`)) {
        seenUnknown.add(`${major}:${sub}`);
        log.info(`unknown event code major=${major} minor=${sub} (not in lib/codes.js); sent as "${action}"`);
      }
      const msg = {
        topic: action,
        payload: { action, label, device: srv.name || srv.host, eventType: e.type, state: e.state,
                   channel: e.channel, time: e.time, majorEventType: major, subEventType: sub,
                   source: e.source || 'stream', raw: e.raw },
      };
      // who it was (the device log knows; the live stream does not): name / employee id / card / door
      if (ace) {
        if (ace.name) msg.payload.name = ace.name;
        if (ace.employeeNoString) msg.payload.employeeNo = ace.employeeNoString;
        if (ace.cardNo) msg.payload.cardNo = ace.cardNo;
        if (ace.doorNo !== undefined) msg.payload.doorNo = ace.doorNo;
      }
      log.debug(`sending "${action}" (${msg.payload.source}${msg.payload.name ? ', ' + msg.payload.name : ''}) to the output`);
      node.send(msg);
    };

    // Input: msg.openDoor = <door number> and/or msg.hangUp = true. The result of each command
    // is sent to the same output (msg.topic = "openDoor"/"hangUp", msg.payload.command = true).
    // Call detection (ring / callAnswered / callEnded / callMissed), polled by the server config node.
    const onCall = (c) => {
      log.debug(`sending "${c.action}" to the output`);
      node.send({
        topic: c.action,
        payload: { action: c.action, label: c.label, device: srv.name || srv.host, eventType: 'callStatus',
                   state: c.status, previous: c.previous, time: c.time, source: 'callStatus' },
      });
    };

    node.on('input', async (msg, send, done) => {
      send = send || ((m) => node.send(m));
      const run = async (name, arg) => {
        const r = await srv.command(name, arg);
        node.status(r.ok ? { fill: 'green', shape: 'dot', text: `${name} ok` } : { fill: 'red', shape: 'dot', text: `${name} failed` });
        setTimeout(() => onState(srv.state), 3000);
        send(Object.assign({}, msg, { topic: name, payload: Object.assign({ action: name, command: true, device: srv.name || srv.host }, r) }));
        if (!r.ok) node.warn(`${name} failed: ${r.error}`);
      };
      try {
        const has = (k) => Object.prototype.hasOwnProperty.call(msg, k);
        if (has('openDoor')) await run('openDoor', msg.openDoor === true ? 1 : msg.openDoor);
        if (has('hangUp') && msg.hangUp) await run('hangUp');
        if (has('capabilities') && msg.capabilities) await run('capabilities');
        if (!has('openDoor') && !has('hangUp') && !(has('capabilities') && msg.capabilities)) {
          node.warn('input ignored: set msg.openDoor = <door number>, msg.hangUp = true or msg.capabilities = true');
        }
        done();
      } catch (e) { done(e); }
    });

    node.toggle = () => srv.setEnabled(!srv.enabled);
    srv.subscribe(onEvent, onState, onCall);
    node.on('close', (done) => { srv.unsubscribe(onEvent, onState, onCall); done(); });
  }
  RED.nodes.registerType('hik-intercom-events', HikEventsNode);
};
