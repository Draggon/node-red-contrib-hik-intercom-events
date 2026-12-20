'use strict';
// Event codes of the DS-KV6124-WBE1 (major 5 = door/access events).
// Labels are the device's own text from its web UI event log, matched to
// AcsEvent minor codes by timestamp and sequence.
// key: `${majorEventType}:${subEventType}`
module.exports = {
  '5:181': { action: 'validPin',               label: 'Authenticated via PIN' },
  '5:150': { action: 'pinFailed',              label: 'Authentication via Password Failed' },
  '5:214': { action: 'unlockRecord',           label: 'Device Unlocking Record Event Reporting' },
  '5:21':  { action: 'doorLockOpen',           label: 'Door Open (Door Lock)' },
  '5:25':  { action: 'doorContactOpen',        label: 'Door Open (Door Contact)' },
  '5:22':  { action: 'doorLockClosed',         label: 'Door Closed (Door Lock)' },
  '5:216': { action: 'doorNotClosedAlarm',     label: 'Door Not Closed Alarm' },
  '5:9':   { action: 'noCardFound',            label: 'No Card No. Found' },
  '5:92':  { action: 'doorAbnormallyUnlocked', label: 'Door Abnormally Unlocked' },
};
