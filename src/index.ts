// Application entry point. The real logger, crash guards and shutdown belong to issue #3.
import { pino } from 'pino';

const logger = pino({ name: 'frezz' });

logger.info('Frezz starting (scaffold only: no services are wired up yet)');
