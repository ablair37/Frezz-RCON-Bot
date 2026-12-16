import { main } from '../index.js';

// Exercise real configuration, log transports and process handlers without network I/O.
void main({
  createApp(config, logger) {
    return {
      start() {
        if (process.argv[2] === 'fail')
          return Promise.reject(new Error('Synthetic startup failure'));
        logger.info({ servers: config.servers.map((server) => server.id) }, 'Frezz started');
        return Promise.resolve();
      },
      stop() {
        logger.info('Application cleanup finished');
        return Promise.resolve();
      },
    };
  },
});
