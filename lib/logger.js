'use strict';
// Tiny leveled logger. Levels: off < error < warn < info < debug.
// Never pass credentials or Authorization headers to it.
const LEVELS = { off: 0, error: 1, warn: 2, info: 3, debug: 4 };

function createLogger(level, sink) {
  let current = LEVELS[level] !== undefined ? LEVELS[level] : LEVELS.warn;
  const make = (name) => (...args) => {
    if (LEVELS[name] <= current) sink(name, args.map(String).join(' '));
  };
  return {
    error: make('error'), warn: make('warn'), info: make('info'), debug: make('debug'),
    setLevel(l) { if (LEVELS[l] !== undefined) current = LEVELS[l]; },
    get level() { return Object.keys(LEVELS).find((k) => LEVELS[k] === current); },
  };
}

// Default sink for command-line use: errors/warnings to stderr, the rest to stdout.
function consoleSink(level, msg) {
  (level === 'error' || level === 'warn' ? console.error : console.log)(`[hik ${level}] ${msg}`);
}

module.exports = { createLogger, consoleSink, LEVELS };
