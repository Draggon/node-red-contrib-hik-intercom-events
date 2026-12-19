'use strict';
// Observed on DS-KV6124-WBE1. Add more as you learn them (major*100000+minor key not needed).
// key: `${majorEventType}:${subEventType}`
module.exports = {
  '5:181': 'validPin',        // confirmed live: PIN entered, door opened
  '5:216': 'doorOpened',      // guess from timing (7 s after PIN) - verify
  '5:22':  'relayClosed',     // community table
  '5:25':  'unknown25',
  '5:92':  'unknown92',
};
