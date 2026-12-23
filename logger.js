'use strict';

const LOG_LEVEL = process.env.LOG_LEVEL || 'info';

let logger;
try {
  const pino = require('pino');
  logger = process.env.WA_BOT_NO_PRETTY
    ? pino({ level: LOG_LEVEL })
    : pino({
      level: LOG_LEVEL,
      transport: {
        target: 'pino-pretty',
        options: {
          colorize: true,
          translateTime: 'HH:MM:ss',
          ignore: 'pid,hostname',
          messageFormat: '{msg}',
          hideObject: true,
        },
      },
    });
} catch (_) {
  // Minimal fallback so unit tests and tooling can load modules without dependencies.
  const noop = () => {};
  logger = { info: noop, warn: noop, error: noop, debug: noop, trace: noop, fatal: noop };
}

module.exports = { logger, LOG_LEVEL };
