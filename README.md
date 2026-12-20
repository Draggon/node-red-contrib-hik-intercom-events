# node-red-contrib-hik-intercom-events

Live events from Hikvision video intercoms (tested on DS-KV6124-WBE1) via ISAPI
`/ISAPI/Event/notification/alertStream` with digest auth. No dependencies.

## Install (on the Node-RED server)

```
cd ~/.node-red
npm install github:Draggon/node-red-contrib-hik-intercom-events
```

Restart Node-RED, add **Hik intercom events**, configure host/user/password.

## Output

One message per live event: `msg.topic` / `msg.payload.action` (e.g. `validPin`), `label` (device text),
`majorEventType`, `subEventType`, `raw`. Use a **switch** node on `msg.payload.action` to react to one kind of event.

The server config has a **Log level** (off, error, warn, info, debug), a **Disabled** switch and a **Test connection** button.
The device accepts only one event-stream client; the button on the node disconnects/reconnects it without a redeploy.

The device replays its stored log on connect; events older than "max event age" (default 60 s) are dropped.
Unknown codes appear as `unknown_MAJOR_SUB` - name them in `lib/codes.js`.

## Standalone CLI

```
HIK_HOST=192.168.x.x HIK_USER=admin HIK_PASS=... node lib/hik-events.js --debug
```
