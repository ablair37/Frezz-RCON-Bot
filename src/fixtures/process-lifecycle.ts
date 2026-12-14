import { setTimeout as delay } from 'node:timers/promises';
import { installProcessHandlers } from '../index.js';
import { createLogger } from '../logger.js';

const mode = process.argv[2];
const logging = createLogger({
  onError: () => {
    void handlers.shutdown('loggerFailure', 1);
  },
});
const keepAlive = setInterval(() => {}, 1000);
const handlers = installProcessHandlers({
  logger: logging.logger,
  closeLogger: logging.close,
  timeoutMs: mode === 'hang' ? 100 : 2000,
  shutdownHandlers: [
    {
      name: 'fixture-service',
      stop: async () => {
        if (mode === 'hang') await new Promise<void>(() => {});
        await delay(10);
        logging.logger.info('Service cleanup finished');
        clearInterval(keepAlive);
      },
    },
  ],
});
await logging.ready;
logging.logger.info('Fixture ready');

switch (mode) {
  case 'exception':
    setImmediate(() => {
      throw new Error('synchronous fixture failure');
    });
    break;
  case 'rejection':
  case 'string-rejection':
    if (mode === 'rejection') {
      void Promise.reject(new Error('asynchronous fixture failure'));
    } else {
      // Verify the guard also handles JavaScript's non-Error rejection reasons.
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      void Promise.reject('non-Error fixture failure');
    }
    // The process must survive the rejection; prove it, then stop normally.
    setTimeout(() => {
      logging.logger.info('Still running after rejection');
      process.emit('SIGTERM');
    }, 100);
    break;
  case 'hang':
    void handlers.shutdown('test');
    break;
  case 'SIGINT':
    process.emit('SIGINT');
    break;
  case 'SIGTERM':
    process.emit('SIGTERM');
    break;
  case 'wait':
    // The parent sends a real OS signal on platforms that support it.
    break;
  default:
    throw new Error('Unknown fixture mode');
}
