# node-red-contrib-hik-intercom-events

Live events from Hikvision video intercoms (tested on DS-KV6124-WBE1) via ISAPI
`/ISAPI/Event/notification/alertStream` with digest auth. No dependencies.

## Install (on the Node-RED server)

```
cd ~/.node-red
npm install github:Draggon/node-red-contrib-hik-intercom-events
```

Restart Node-RED, add **Hik intercom events**, configure host/user/password.

## Outputs

1. All live events (`msg.payload.action`, `majorEventType`, `subEventType`, `raw`).
2. Valid PIN only (major 5 / sub 181).

The device replays its stored log on connect; events older than "max event age" (default 60 s) are dropped.
Unknown codes appear as `unknown_MAJOR_SUB` - name them in `lib/codes.js`.

## Standalone CLI

```
HIK_HOST=192.168.x.x HIK_USER=admin HIK_PASS=... node lib/hik-events.js --debug
```
