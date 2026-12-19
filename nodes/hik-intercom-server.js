module.exports = function (RED) {
  function HikServer(config) {
    RED.nodes.createNode(this, config);
    this.host = config.host;
    this.port = parseInt(config.port, 10) || 80;
    this.https = !!config.https;
    this.maxAgeSec = config.maxAgeSec === '' || config.maxAgeSec === undefined ? 60 : parseInt(config.maxAgeSec, 10);
  }
  RED.nodes.registerType('hik-intercom-server', HikServer, {
    credentials: { user: { type: 'text' }, password: { type: 'password' } },
  });
};
