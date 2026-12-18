import { randomUUID } from 'node:crypto';
import type { AppConfig } from '../../config/index.js';
import { isValidPlayFabId } from '../../db/index.js';
import { canUseCommand } from '../../discord/permissions.js';
import type { AdminIdentityService } from '../identity/index.js';
import type { PersistedPunishment } from '../moderation/types.js';
import { banLock, capLock, cooldownLock, DuplicateLockError, isCapLock } from './locks.js';
import type {
  Appeal,
  AppealActor,
  AppealForm,
  AppealHistoryEntry,
  AppealOutcome,
  AppealStatus,
  AppealStore,
  MessageLocation,
} from './types.js';

/** Errors whose message is written for the Discord user. Never contains user-supplied text. */
export class AppealError extends Error {}

export const GLOBAL_SCOPE = 'GLOBAL';
const LOCAL_TYPES = ['ban', 'unban', 'globalban', 'globalunban'] as const;
const GLOBAL_TYPES = ['globalban', 'globalunban'] as const;
/** Bounds ticket-channel spam from one account. */
export const MAX_ACTIVE_APPEALS_PER_OPENER = 3;
/** An `opening` row older than this is a crashed ticket creation and may be retired. */
export const STALE_OPENING_MS = 10 * 60_000;
/** A `processing` claim older than this is a crashed approval (approval is bounded at 60 s). */
export const STALE_PROCESSING_MS = 10 * 60_000;
export const MAX_APPEAL_REASON = 1000;
export const NO_MATCHING_BAN =
  'No active ban matches that player and ban. No appeal was opened. Check your PlayFab ID and try again.';
const OPEN_FAILED =
  'Could not open your appeal right now. No appeal was opened. Please try again later.';
const TICKET_FAILED = 'Could not create your appeal ticket. Please try again later.';
export const INTERRUPTED =
  'This approval was interrupted before its result was saved, so the unban may or may not have happened. Check the server ban list, then reconcile the appeal (see docs/STARTUP.md).';

export async function appealBound<T>(work: Promise<T>, ms = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((_, reject) => {
        timer = setTimeout(
          () => reject(new AppealError('Operation timed out; check the appeal before retrying.')),
          ms,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** A ticket channel found in the appeals category, by the appeal id in its topic. */
export interface TicketChannel {
  channelId: string;
  appealId: string;
}

export interface AppealServiceOptions {
  config: Pick<AppConfig, 'discord' | 'servers' | 'appeals'>;
  store: AppealStore;
  identities: Pick<AdminIdentityService, 'resolveIdentity'>;
  /** Current guild roles, fetched fresh: never cached or taken from the interaction payload. */
  getRoleIds(discordId: string): Promise<readonly string[]>;
  /** Unban through the shared moderation path; see `createAppealUnbanExecutor`. */
  apply(appeal: Appeal, reviewer: AppealActor): Promise<AppealOutcome>;
  /** True once the shared global unban path (#118) is wired into `apply`. */
  globalUnbanAvailable?: boolean;
  /** Create the private ticket and post the decision message; returns that message. */
  createTicket(appeal: Appeal, staffRoleIds: string[]): Promise<MessageLocation>;
  /** Clear the decision buttons and tell the player the outcome in the ticket. */
  update(appeal: Appeal): Promise<void>;
  /** Delete a ticket channel. Without it, tickets cannot be closed and orphans stay. */
  deleteTicket?(channelId: string): Promise<void>;
  /** Ticket channels in the appeals category, for `reconcileTickets`. */
  listTickets?(): Promise<TicketChannel[]>;
  now?: () => number;
}

function isActive(row: PersistedPunishment, now: number): boolean {
  // Unknown duration (legacy rows) is treated as active; the executor checks the live ban list.
  if (row.durationMinutes === undefined || row.durationMinutes === 0) return true;
  return new Date(row.date).getTime() + row.durationMinutes * 60_000 > now;
}

export class AppealService {
  private readonly now: () => number;
  constructor(private readonly options: AppealServiceOptions) {
    this.now = options.now ?? Date.now;
  }

  private entry(status: AppealStatus, actor?: AppealActor, note?: string): AppealHistoryEntry {
    return {
      at: new Date(this.now()),
      status,
      ...(actor ? { actorId: actor.id, actorName: actor.name } : {}),
      ...(note ? { note } : {}),
    };
  }

  private serverName(serverId: string): string {
    if (serverId === GLOBAL_SCOPE) return 'Global';
    return this.options.config.servers.find((s) => s.id === serverId)?.name ?? serverId;
  }

  private may(held: readonly string[], command: string, banServerId: string): boolean {
    return canUseCommand({
      roles: this.options.config.discord.roles,
      memberRoleIds: held,
      access: 'restricted',
      command,
      serverId: banServerId === GLOBAL_SCOPE ? undefined : banServerId,
    });
  }

  /** Local bans on each configured server, then a global ban; each must be the latest action. */
  async activeBans(playFabId: string): Promise<PersistedPunishment[]> {
    const { store, config } = this.options;
    const now = this.now();
    const [locals, global] = await Promise.all([
      Promise.all(
        config.servers.map((server) =>
          appealBound(store.latestAction(playFabId, [server.id, GLOBAL_SCOPE], LOCAL_TYPES)),
        ),
      ),
      appealBound(store.latestAction(playFabId, [GLOBAL_SCOPE], GLOBAL_TYPES)),
    ]);
    const bans = locals.filter(
      (row, index): row is PersistedPunishment =>
        row?.type === 'ban' &&
        row.serverId === config.servers[index]!.id &&
        Boolean(row.id) &&
        isActive(row, now),
    );
    if (global?.type === 'globalban' && global.id && isActive(global, now)) bans.push(global);
    return bans;
  }

  /** The appealed ban, if it is still the latest action in its scope and still active. */
  private async currentBan(appeal: Appeal): Promise<PersistedPunishment | null> {
    const global = appeal.banServerId === GLOBAL_SCOPE;
    const row = await appealBound(
      this.options.store.latestAction(
        appeal.playFabId,
        global ? [GLOBAL_SCOPE] : [appeal.banServerId, GLOBAL_SCOPE],
        global ? GLOBAL_TYPES : LOCAL_TYPES,
      ),
    );
    return row?.id === appeal.banId && isActive(row, this.now()) ? row : null;
  }

  /** Role ids holding `appeals` for this ban's scope: they see and decide its ticket. */
  staffRoleIds(banServerId: string): string[] {
    const serverId = banServerId === GLOBAL_SCOPE ? undefined : banServerId;
    const ids = this.options.config.discord.roles
      .filter((role) =>
        canUseCommand({
          roles: [role],
          memberRoleIds: role.ids,
          access: 'restricted',
          command: 'appeals',
          serverId,
        }),
      )
      .flatMap((role) => role.ids);
    return [...new Set(ids)].slice(0, 50);
  }

  private async resolvePlayer(input: string): Promise<string> {
    if (isValidPlayFabId(input)) return input.toUpperCase();
    const players = await appealBound(this.options.store.findPlayersByName(input, 5));
    if (players.length > 1)
      throw new AppealError(
        'Several players have used that name. Enter your PlayFab ID instead. No appeal was opened.',
      );
    if (!players.length) throw new AppealError(NO_MATCHING_BAN);
    return players[0]!.playFabId.toUpperCase();
  }

  private chooseBan(bans: PersistedPunishment[], which: string): PersistedPunishment {
    const wanted = which.trim().toLowerCase();
    const matches = wanted
      ? bans.filter((ban) =>
          ban.serverId === GLOBAL_SCOPE
            ? wanted === 'global'
            : ban.serverId.toLowerCase() === wanted ||
              this.serverName(ban.serverId).toLowerCase() === wanted,
        )
      : bans;
    if (!matches.length) throw new AppealError(NO_MATCHING_BAN);
    if (matches.length > 1)
      throw new AppealError(
        `You have more than one active ban (${matches
          .map((ban) => this.serverName(ban.serverId))
          .join(', ')}). Enter which one to appeal. No appeal was opened.`,
      );
    return matches[0]!;
  }

  private stale(date: Date | undefined, ms: number): boolean {
    return date !== undefined && new Date(date).getTime() + ms <= this.now();
  }

  /**
   * A `processing` claim whose approval crashed: record the result as unknown (the unban may
   * have been sent) and free the opener's cap slot. The ban lock stays until staff reconcile.
   */
  private async markInterrupted(appeal: Appeal): Promise<Appeal | null> {
    const interrupted = await appealBound(
      this.options.store.transition(
        appeal.id,
        'processing',
        {
          status: 'unknown',
          active: true,
          locks: (appeal.locks ?? []).filter((lock) => !isCapLock(lock)),
          outcome: INTERRUPTED,
        },
        this.entry('unknown', undefined, 'Interrupted approval detected'),
      ),
    );
    if (interrupted) await this.publishOutcome(interrupted);
    return interrupted;
  }

  /**
   * Release what a lock holder no longer needs: a crashed ticket creation, a crashed approval,
   * or a denial whose cooldown ended. True when something changed, so the caller may retry.
   */
  private async recover(holder: Appeal): Promise<boolean> {
    const { store } = this.options;
    if (holder.status === 'opening' && this.stale(holder.date, STALE_OPENING_MS))
      return Boolean(
        await appealBound(
          store.transition(
            holder.id,
            'opening',
            {
              status: 'failed',
              active: false,
              locks: [],
              outcome: 'Ticket creation did not finish.',
            },
            this.entry('failed', undefined, 'Stale ticket creation retired'),
          ),
        ),
      );
    if (holder.status === 'processing' && this.stale(holder.claimedAt, STALE_PROCESSING_MS))
      return Boolean(await this.markInterrupted(holder));
    if (holder.status === 'denied' && this.stale(holder.holdUntil, 0))
      return Boolean(
        await appealBound(
          store.transition(
            holder.id,
            'denied',
            { locks: [] },
            this.entry('denied', undefined, 'Cooldown ended'),
          ),
        ),
      );
    return false;
  }

  private conflict(holder: Appeal): AppealError {
    if (holder.status === 'denied' && holder.holdUntil) {
      const until = Math.ceil(new Date(holder.holdUntil).getTime() / 1000);
      return new AppealError(
        `An appeal for this ban was denied recently. You can appeal again <t:${until}:R>.`,
      );
    }
    return new AppealError(
      'An appeal for this ban is already open. Use the existing ticket instead. If you did not open it, link your Discord account to your player and ask staff to deny it.',
    );
  }

  /**
   * Insert the appeal holding its ban, cooldown and cap locks. The insert is the check: a
   * concurrent open or decision on another instance cannot slip between a read and a write.
   */
  private async claim(draft: Appeal): Promise<Appeal> {
    const fixed = [banLock(draft.banId), cooldownLock(draft.banId, draft.openerId)];
    let slot = 0;
    for (let attempt = 0; attempt < MAX_ACTIVE_APPEALS_PER_OPENER + 4; attempt += 1) {
      if (slot >= MAX_ACTIVE_APPEALS_PER_OPENER)
        throw new AppealError(
          'You already have the maximum number of open appeals. Wait for a decision first.',
        );
      const appeal = { ...draft, locks: [...fixed, capLock(draft.openerId, slot)] };
      try {
        await appealBound(this.options.store.create(appeal));
        return appeal;
      } catch (error) {
        if (!(error instanceof DuplicateLockError) || !error.lock)
          throw new AppealError(OPEN_FAILED);
        let holder: Appeal | null;
        try {
          holder = await appealBound(this.options.store.holderOf(error.lock));
          // Released meanwhile, or released now: try the same locks again.
          if (!holder || (await this.recover(holder))) continue;
        } catch {
          throw new AppealError(OPEN_FAILED);
        }
        if (isCapLock(error.lock)) {
          slot += 1;
          continue;
        }
        throw this.conflict(holder);
      }
    }
    throw new AppealError(OPEN_FAILED);
  }

  private async retire(id: string, outcome: string): Promise<void> {
    await appealBound(
      this.options.store.transition(
        id,
        'opening',
        { status: 'failed', active: false, locks: [], outcome },
        this.entry('failed', undefined, outcome),
      ),
    ).catch(() => undefined);
  }

  /** Best-effort channel delete; false when it failed or is not available. */
  private async removeTicket(channelId: string): Promise<boolean> {
    if (!this.options.deleteTicket) return false;
    try {
      await appealBound(this.options.deleteTicket(channelId));
      return true;
    } catch {
      return false;
    }
  }

  /** Open an appeal from the panel modal. Creates no ticket unless a matching active ban exists. */
  async open(actor: AppealActor, form: AppealForm): Promise<Appeal> {
    const { config, store, identities } = this.options;
    if (!config.appeals.enabled) throw new AppealError('Ban appeals are not enabled.');
    const player = form.player.trim();
    const reason = form.reason.trim();
    if (!player || player.length > 100)
      throw new AppealError('Enter your PlayFab ID or in-game name (up to 100 characters).');
    if (!reason || reason.length > MAX_APPEAL_REASON)
      throw new AppealError('Give a reason of 1–1000 characters.');
    if (form.ban.trim().length > 100) throw new AppealError(NO_MATCHING_BAN);

    const playFabId = await this.resolvePlayer(player);
    const ban = this.chooseBan(await this.activeBans(playFabId), form.ban);
    const [opener, owner] = await Promise.all([
      appealBound(identities.resolveIdentity({ discordId: actor.id })),
      appealBound(identities.resolveIdentity({ playFabId })),
    ]);
    const openerPlayer = opener?.playFabId?.toUpperCase();
    if (openerPlayer && openerPlayer !== playFabId)
      throw new AppealError(
        'Your Discord account is linked to a different player, so you cannot appeal this ban. No appeal was opened.',
      );
    // A linked player appeals only from their own account: nobody else can take the ban's
    // appeal slot, read its ticket or get it denied on their behalf.
    if (
      owner?.playFabId?.toUpperCase() === playFabId &&
      owner.discordId &&
      owner.discordId !== actor.id
    )
      throw new AppealError(
        'This player is linked to another Discord account. Appeal from that account. No appeal was opened.',
      );

    const appeal = await this.claim({
      id: randomUUID(),
      banId: ban.id!,
      banServerId: ban.serverId,
      banType: ban.type === 'globalban' ? 'globalban' : 'ban',
      ...(ban.durationMinutes !== undefined ? { banDurationMinutes: ban.durationMinutes } : {}),
      banDate: new Date(ban.date),
      ...(ban.reason ? { banReason: ban.reason.slice(0, 500) } : {}),
      playFabId,
      playerName: (ban.playerName ?? playFabId).slice(0, 100),
      openerId: actor.id,
      openerName: actor.name.slice(0, 100),
      openerLinked: openerPlayer === playFabId || owner?.discordId === actor.id,
      reason,
      status: 'opening',
      active: true,
      date: new Date(this.now()),
      history: [this.entry('opening', actor)],
    });

    const creating = this.options.createTicket(appeal, this.staffRoleIds(appeal.banServerId));
    let ticket: MessageLocation;
    try {
      ticket = await appealBound(creating, 10_000);
    } catch {
      // A creation that lands after we gave up would leave an unusable channel: delete it then.
      creating.then(
        (late) => void this.removeTicket(late.channelId),
        () => undefined,
      );
      await this.retire(appeal.id, 'Ticket creation failed.');
      throw new AppealError(TICKET_FAILED);
    }
    let opened: Appeal | null = null;
    try {
      opened = await appealBound(
        store.transition(appeal.id, 'opening', { status: 'open', ticket }, this.entry('open')),
      );
    } catch {
      // A timeout or lost acknowledgement does not mean the save failed: settle it below.
    }
    return opened ?? this.settleUnsavedTicket(appeal.id, ticket);
  }

  /**
   * The `opening -> open` save returned nothing or failed, possibly after committing. Only the
   * stored row decides: a ticket it owns (open, or already claimed by a reviewer) is kept and
   * returned. The channel is deleted only once the row is known not to own it, and a row still
   * `opening` is retired first, so a late save cannot attach a deleted ticket.
   */
  private async settleUnsavedTicket(id: string, ticket: MessageLocation): Promise<Appeal> {
    const unsure = new AppealError(
      `Your appeal may have been opened. Check <#${ticket.channelId}>; if it is not there, try again in a few minutes.`,
    );
    const outcome = 'Ticket could not be saved.';
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let saved: Appeal | null;
      let retired: Appeal | null = null;
      try {
        saved = await appealBound(this.options.store.get(id));
        if (saved?.ticket?.channelId === ticket.channelId) return saved;
        if (saved?.status === 'opening')
          retired = await appealBound(
            this.options.store.transition(
              id,
              'opening',
              { status: 'failed', active: false, locks: [], outcome },
              this.entry('failed', undefined, outcome),
            ),
          );
      } catch {
        // Unknown state: never delete a ticket the saved row might own. Startup reconcile
        // removes the channel later if no row owns it.
        throw unsure;
      }
      // Missing, retired just now, or decided without this ticket: nothing owns the channel.
      if (saved?.status !== 'opening' || retired) {
        await this.removeTicket(ticket.channelId);
        throw new AppealError(TICKET_FAILED);
      }
      // Changed between the read and the retire: read it again.
    }
    throw unsure;
  }

  private async publishOutcome(appeal: Appeal): Promise<string> {
    const outcome = appeal.outcome ?? 'Appeal handled.';
    try {
      await appealBound(this.options.update(appeal));
    } catch {
      return `${outcome} The ticket could not be updated; the saved decision stands.`;
    }
    return outcome;
  }

  /**
   * Check message binding and the reviewer's current roles before a decision modal or decision.
   * Returns a message (nothing to decide) or the open appeal.
   */
  async prepareReview(
    id: string,
    actor: AppealActor,
    location: MessageLocation,
    approve: boolean,
  ): Promise<Appeal | string> {
    const appeal = await appealBound(this.options.store.get(id));
    if (!appeal) return 'Appeal not found.';
    if (
      appeal.ticket?.channelId !== location.channelId ||
      appeal.ticket.messageId !== location.messageId
    )
      throw new AppealError('Wrong appeal message.');
    if (appeal.status !== 'open' && appeal.status !== 'processing')
      return `This appeal is already ${appeal.status}.`;
    if (appeal.openerId === actor.id) throw new AppealError('You cannot decide your own appeal.');
    const [held, reviewer] = await Promise.all([
      appealBound(this.options.getRoleIds(actor.id)),
      appealBound(this.options.identities.resolveIdentity({ discordId: actor.id })),
    ]);
    if (reviewer?.playFabId?.toUpperCase() === appeal.playFabId)
      throw new AppealError('You cannot decide an appeal for your own player.');
    const global = appeal.banServerId === GLOBAL_SCOPE;
    if (!this.may(held, 'appeals', appeal.banServerId))
      throw new AppealError('You do not have the appeals permission for this ban.');
    if (approve && !this.may(held, global ? 'globalunban' : 'unban', appeal.banServerId))
      throw new AppealError('Approving needs unban permission for the banned server.');
    if (appeal.status === 'processing') {
      if (!this.stale(appeal.claimedAt, STALE_PROCESSING_MS))
        return 'This appeal is already being processed.';
      return (await this.markInterrupted(appeal).catch(() => null))
        ? INTERRUPTED
        : 'This appeal is already being processed.';
    }
    return appeal;
  }

  async review(
    id: string,
    actor: AppealActor,
    location: MessageLocation,
    approve: boolean,
    denialReason = '',
  ): Promise<string> {
    const appeal = await this.prepareReview(id, actor, location, approve);
    if (typeof appeal === 'string') return appeal;
    const reviewer = { reviewerId: actor.id, reviewerName: actor.name.slice(0, 100) };
    if (!approve) {
      denialReason = denialReason.trim();
      if (denialReason.length > MAX_APPEAL_REASON)
        throw new AppealError('The denial reason must be at most 1000 characters.');
      const decidedAt = new Date(this.now());
      const cooldownMs = this.options.config.appeals.cooldownHours * 3_600_000;
      // The denied account always waits out the cooldown. The whole ban waits only when the
      // denied account is the player's own linked one: an unlinked account cannot lock the
      // real player out by getting denied.
      const keep =
        cooldownMs > 0
          ? (appeal.locks ?? []).filter(
              (lock) =>
                lock === cooldownLock(appeal.banId, appeal.openerId) ||
                (appeal.openerLinked && lock === banLock(appeal.banId)),
            )
          : [];
      const denied = await appealBound(
        this.options.store.transition(
          id,
          'open',
          {
            status: 'denied',
            active: false,
            locks: keep,
            ...(keep.length ? { holdUntil: new Date(decidedAt.getTime() + cooldownMs) } : {}),
            ...reviewer,
            ...(denialReason ? { denialReason } : {}),
            outcome: 'Denied; the ban is unchanged.',
            decidedAt,
          },
          this.entry('denied', actor),
        ),
      );
      if (!denied) return 'Another reviewer already handled this appeal.';
      return this.publishOutcome(denied);
    }
    if (appeal.banServerId === GLOBAL_SCOPE && !this.options.globalUnbanAvailable)
      return 'Global unbans are not available yet (#118). The appeal stays open; no action was sent.';
    // The conditional claim makes approval single-use: a second click sees no `open` row.
    const claimed = await appealBound(
      this.options.store.transition(
        id,
        'open',
        { status: 'processing', claimedAt: new Date(this.now()) },
        this.entry('processing', actor),
      ),
    );
    if (!claimed) return 'Another reviewer already handled this appeal.';
    let ban: PersistedPunishment | null | undefined;
    try {
      ban = await this.currentBan(claimed);
    } catch {
      ban = undefined;
    }
    const outcome: AppealOutcome =
      ban === undefined
        ? { status: 'failed', detail: 'Could not verify the ban; no unban was sent.', retry: true }
        : ban === null
          ? {
              status: 'failed',
              detail: 'The ban was already lifted, expired or replaced; no unban was sent.',
            }
          : await appealBound(this.options.apply(claimed, actor), 60_000).catch(
              // The executor reports every failure before its send as `failed`, so a throw or
              // a timeout here may have followed the send.
              (): AppealOutcome => ({
                status: 'unknown',
                detail: 'Could not confirm the unban. Do not retry; check the server ban list.',
              }),
            );
    if (outcome.status === 'failed' && outcome.retry) {
      // Nothing was sent: hand the appeal back so staff can approve again later.
      const reopened = await appealBound(
        this.options.store.transition(
          id,
          'processing',
          { status: 'open', outcome: outcome.detail },
          this.entry('open', actor, outcome.detail),
        ),
      ).catch(() => null);
      return reopened
        ? `${outcome.detail} The appeal stays open; try again later.`
        : `${outcome.detail} Saving the result failed; reconcile the appeal manually.`;
    }
    const result =
      (await appealBound(
        this.options.store.transition(
          id,
          'processing',
          {
            status: outcome.status,
            active: outcome.status === 'unknown',
            // Unknown keeps the ban locked (the unban may have happened) but frees the cap.
            locks:
              outcome.status === 'unknown'
                ? (claimed.locks ?? []).filter((lock) => !isCapLock(lock))
                : [],
            ...reviewer,
            outcome: outcome.detail,
            decidedAt: new Date(this.now()),
          },
          this.entry(outcome.status, actor, outcome.detail),
        ),
      ).catch(() => null)) ??
      ({
        ...claimed,
        ...reviewer,
        status: outcome.status,
        outcome: `${outcome.detail} Saving the result failed; reconcile the appeal manually.`,
      } satisfies Appeal);
    return this.publishOutcome(result);
  }

  /** Staff close a decided appeal's ticket channel (Discord allows 50 channels per category). */
  async closeTicket(id: string, actor: AppealActor, channelId: string): Promise<string> {
    const { store } = this.options;
    if (!this.options.deleteTicket) return 'Closing tickets is not available.';
    const appeal = await appealBound(store.get(id));
    if (!appeal) return 'Appeal not found.';
    if (appeal.ticket?.channelId !== channelId) throw new AppealError('Wrong appeal ticket.');
    const held = await appealBound(this.options.getRoleIds(actor.id));
    if (!this.may(held, 'appeals', appeal.banServerId))
      throw new AppealError('You do not have the appeals permission for this ban.');
    if (appeal.ticketClosedAt) return 'This ticket is already closed.';
    if (appeal.active) return 'Decide the appeal before closing its ticket.';
    const closed = await appealBound(
      store.markTicketClosed(
        id,
        new Date(this.now()),
        this.entry(appeal.status, actor, 'Ticket closed'),
      ),
    );
    if (!closed) return 'This ticket is already closed.';
    return (await this.removeTicket(channelId))
      ? 'Closing this ticket.'
      : 'The ticket is marked closed, but the channel could not be deleted. Delete it manually.';
  }

  /**
   * Delete ticket channels no appeal row owns: a creation that finished after the bot gave up
   * or restarted. Run once after login; returns how many were deleted.
   *
   * Once `signal` aborts, no further read or delete starts: a read that resolves late never
   * leads to a delete, because the row it returned may no longer be current. A delete already
   * sent before the abort may still land; the next startup checks the remaining tickets.
   */
  async reconcileTickets(signal?: AbortSignal): Promise<number> {
    if (!this.options.listTickets || !this.options.deleteTicket || signal?.aborted) return 0;
    let removed = 0;
    const tickets = await appealBound(this.options.listTickets(), 15_000);
    for (const { channelId, appealId } of tickets) {
      if (signal?.aborted) break;
      const appeal = await appealBound(this.options.store.get(appealId));
      if (signal?.aborted) break;
      if (appeal?.ticket?.channelId === channelId) continue;
      // Possibly still being created by a request in flight right now.
      if (appeal?.status === 'opening' && !this.stale(appeal.date, STALE_OPENING_MS)) continue;
      if (await this.removeTicket(channelId)) removed += 1;
    }
    return removed;
  }
}
