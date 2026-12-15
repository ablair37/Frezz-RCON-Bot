import type { Logger } from 'pino';
import { AdminActivityTracker } from './activity.js';
import { aggregatePlaytime, type PlaytimeReport, type PlaytimeReportOptions } from './report.js';
import { createMongoAdminActivityStore, createMongoAdminRosterStore } from './stores.js';
import type { AdminActivityStore, AdminRosterStore } from './types.js';

export interface AdminPlaytimeReporterOptions {
  activityStore?: AdminActivityStore;
  rosterStore?: AdminRosterStore;
  tracker?: AdminActivityTracker;
  now?: () => Date;
  logger?: Logger;
}

/**
 * Reads playtime for the Discord /admins command without needing a live ServerManager.
 * Rolls active sessions over UTC midnights, queries the date range, and enriches admins
 * with their separately stored Discord identity from the roster.
 */
export class AdminPlaytimeReporter {
  readonly tracker: AdminActivityTracker;
  readonly rosterStore: AdminRosterStore;
  private readonly nowFn: () => Date;

  constructor(options: AdminPlaytimeReporterOptions = {}) {
    this.nowFn = options.now ?? (() => new Date());
    this.tracker =
      options.tracker ??
      new AdminActivityTracker({
        store: options.activityStore ?? createMongoAdminActivityStore(),
        now: this.nowFn,
        logger: options.logger,
      });
    this.rosterStore = options.rosterStore ?? createMongoAdminRosterStore();
  }

  async getPlaytimeReport(options: PlaytimeReportOptions): Promise<PlaytimeReport> {
    const now = options.now ?? this.nowFn();
    await this.tracker.rollover(now);
    const records = await this.tracker.store.findActivityInRange(
      options.fromDate,
      options.toDate,
      options.serverId,
    );
    const roster =
      options.roster ??
      (options.serverId !== undefined
        ? await this.rosterStore.findByServer(options.serverId)
        : await this.rosterStore.findAll());
    return aggregatePlaytime(records, { ...options, now, roster });
  }
}
