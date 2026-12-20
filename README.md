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

## Commands (input)

Send to the node's input: `msg.openDoor = 1` (door number) unlocks a door, `msg.hangUp = true` stops ringing and
ends/rejects the call. The result comes out of the same output (`msg.topic` = `openDoor`/`hangUp`,
`msg.payload.command` = `true`, `msg.payload.ok`, `msg.payload.error`). Refused while the server is disabled.
Opening a door is a physical action: wire this input only to flows you trust.

ISAPI calls: `PUT /ISAPI/VideoIntercom/remoteOpenDoor` (fallback `PUT /ISAPI/AccessControl/RemoteControl/door/N`);
`DELETE /ISAPI/VideoIntercom/ring`, then `PUT /ISAPI/VideoIntercom/callSignal?format=json` with `hangUp` and `reject`.

The server config has a **Log level** (off, error, warn, info, debug), an **Enabled** switch and a **Test connection** button.
The device accepts only one event-stream client; the button on the node disconnects/reconnects it without a redeploy.

The device replays its stored log on connect; events older than "max event age" (default 60 s) are dropped.
Unknown codes appear as `unknown_MAJOR_SUB` - name them in `lib/codes.js`.

## Check what your intercom supports (read-only)

```
HIK_HOST=192.168.x.x HIK_USER=admin HIK_PASS=... node lib/probe.js           # capabilities + call status
HIK_HOST=192.168.x.x HIK_USER=admin HIK_PASS=... node lib/probe.js --watch   # also print call-status changes (idle/ring/onCall)
```

Sends GET requests only (nothing is unlocked or changed). Run it with `--watch` and press the call button to see whether
`/ISAPI/VideoIntercom/callStatus` reports the ring on your model.

## Standalone CLI

```
HIK_HOST=192.168.x.x HIK_USER=admin HIK_PASS=... node lib/hik-events.js --debug
```
