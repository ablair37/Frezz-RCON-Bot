export {
  AdminActivityTracker,
  nextUtcMidnight,
  splitSessionAtUtcMidnight,
  startOfUtcDay,
  utcDateKey,
  type ActiveAdminSession,
  type ActivitySegment,
  type AdminActivityTrackerOptions,
  type AdminEventManager,
  type EndSessionInput,
  type EndSessionResult,
  type RecoveryOptions,
  type RecoveryResult,
  type StartSessionInput,
  type StartSessionResult,
  type StopResult,
} from './activity.js';
export {
  aggregatePlaytime,
  type PlaytimeAdminSummary,
  type PlaytimeReport,
  type PlaytimeReportOptions,
  type PlaytimeServerBreakdown,
  type PlaytimeTotals,
} from './report.js';
export { AdminPlaytimeReporter, type AdminPlaytimeReporterOptions } from './reporter.js';
export {
  AdminFeatureError,
  AdminService,
  isAdminCommandRejectedResponse,
  isAdminCommandSuccessResponse,
  type AdminServiceOptions,
} from './service.js';
export { createMongoAdminActivityStore, createMongoAdminRosterStore } from './stores.js';
export type {
  AdminActivityRecord,
  AdminActivityStore,
  AdminIdentityLinkErrorCode,
  AdminIdentityLinkFailure,
  AdminIdentityLinkOutcome,
  AdminIdentityLinkSuccess,
  AdminManagerPort,
  AdminMutationAction,
  AdminMutationInput,
  AdminRosterRecord,
  AdminRosterStore,
  AdminServerConnectionLike,
  GlobalAdminInput,
  GlobalAdminResult,
  ServerAdminResult,
} from './types.js';
export {
  optionalDiscordId,
  optionalTrimmed,
  requirePlayFabId,
  requireServerId,
  requireValidDate,
  type AdminFeatureErrorCode,
} from './validation.js';
