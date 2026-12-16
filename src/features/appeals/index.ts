export {
  AppealError,
  AppealService,
  appealBound,
  GLOBAL_SCOPE,
  MAX_ACTIVE_APPEALS_PER_OPENER,
  NO_MATCHING_BAN,
  type AppealServiceOptions,
  type TicketChannel,
} from './service.js';
export { DuplicateLockError } from './locks.js';
export { createAppealUnbanExecutor, type AppealUnbanExecutorOptions } from './executor.js';
export { AppealModel, MongoAppealStore } from './store.js';
export { formatAppealHistory } from './history.js';
export type {
  Appeal,
  AppealActor,
  AppealForm,
  AppealHistoryEntry,
  AppealOutcome,
  AppealStatus,
  AppealStore,
  MessageLocation,
} from './types.js';
