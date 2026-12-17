# Human moderation barriers and overrides

`ModerationPolicy` is the common admission boundary for human local, global, and
synchronized ban/mute requests. It supplements normal command permissions and
live-admin checks; it does not grant permission to moderate a server. Automated
warn/AutoMod escalation belongs to the separate bot-policy pipeline.

## Composition

Construct one `MongoModerationPolicyStore`, call `initialize()` at startup, and
supply it to `ModerationPolicy` together with `config.banLimits`, `config.servers`,
`config.discord.roles`, the unified identity service, and a fresh guild role
lookup. The Mongo store requires a replica set/Atlas with transaction support.
It fails closed if admission checks or audit persistence fail; it never falls
back to an unlocked count-and-send path.

For a command that owns dispatch:

```ts
const result = await policy.execute(
  {
    serverIds: destinations, // all servers, including source for sync
    type: 'globalban',
    playFabId: resolvedTargetId,
    durationMinutes,
    actor: { source: 'discord', discordId: interaction.user.id, name: interaction.user.username },
    override: { confirmed: explicitOverrideConfirmation, reason: overrideReason },
  },
  async (admission) => {
    // Recheck ordinary live permissions and destination availability here.
    // Dispatch once, validate RCON responses, and record the punishment using
    // idempotencyKey: admission.id and the resolved admission.admin identifiers.
    return dispatchAndRecord(admission);
  },
);
if (!result.allowed) await reply(result.message);
```

`createPunishmentPolicyCheck(policy)` has the existing in-game `checkLimits`
signature and uses the command-generated `RecordPunishmentInput.idempotencyKey`
for the admission. Pass that same key to `recordPunishment` after confirmation.
For Discord/global/sync adapters, its optional context callback supplies all
`serverIds` plus the explicit override confirmation/reason. The default supports
local commands only; global requests without destinations are rejected.
Do not run both this pre-send adapter and `execute` for the same operation.
An admission is one use, not a reusable token; duplicate UUIDs are denied by the
unique index. Never accept actor IDs, roles or idempotency keys from user text.

Global requests are checked against every destination before any fan-out. One
logical global request consumes one admin slot, not one per server. A sync
handler uses the originating human identity and one policy boundary around the
whole replication operation. Do not recursively re-admit each destination.
A direct console action has already happened when its broadcast arrives: policy
can stop subsequent bot replication, but cannot undo/prevent that original action.

`GlobalPunishmentService` (`global.ts`) is the dispatcher for both cases. Wrap
each logical operation in exactly one `policy.execute` with
`serverIds: service.policyServerIds()` (global) or
`service.policyServerIds(sourceServerId)` (sync, includes the source), and call
`service.apply(...)` / `service.syncFromServer(...)` inside it with
`idempotencyKey: admission.id`. `apply` writes the single GLOBAL row with that
key, so a retry of the same operation never writes a second row. Both methods
reject a missing key before any RCON command is sent. Unban/unmute are not
policy-limited; give them a command-generated UUID instead.

The callers that follow this contract are the `/globalban`, `/globalmute`, `/globalunban`
and `/globalunmute` commands (`src/discord/commands/moderation/global-shared.ts`) and
`createPunishmentSyncHandler` (`global-sync.ts`). The commands key the admission (and the
GLOBAL row) on their Discord interaction, so running the same interaction again is refused by
the admission's unique index. The sync handler only copies a recorded, first-seen in-game
admin action (never a bot echo or the configured RCON punishment actor), does nothing while
`syncServerPunishments` is off, and reuses the source row's idempotency key as the admission
id, so the copy takes no second admin slot and a repeated event is admitted once.

Both paths persist per-destination delivery evidence in `punishment_destinations`
under the operation key, server ID, and confirmation status. This protects synced bans and mutes without
adding a second punishment or admin action. A socket write without confirmation
can protect a restriction, but cannot prove a release. Queue expiry before the
socket write produces no delivery evidence. Check the reported destination-state
warning before acting again if a database write fails.

The application entrypoint currently does not compose live services. This module
exports the policy, command adapter and webhook poster for that composition;
it does not start Discord/RCON/Mongo or retrofit unmerged command branches on import.
The caller must route **every** human ban/mute entrypoint through this boundary.

## Counting and concurrency

- Counts include ban/mute/globalban/globalmute across all servers, matching both
  verified linked PlayFab and Discord IDs. Names never act as identity selectors.
- Historical punishment rows count once by idempotency key (legacy rows by row ID).
  Durable admissions with no matching punishment row count too. This prevents
  concurrent requests from consuming the same last slot, survives restart, and
  counts requests with an unknown RCON outcome conservatively until the window expires.
- Denied admissions do not count. A failed dispatch is never automatically re-admitted,
  and a command that reached a server (refused, or sent without a reply) is never
  automatically resent. Only global/sync destinations the command provably never
  reached are redelivered later, under the original admission (see "Redelivery queue").
  Failures may consume a slot even if RCON never ran; this is deliberate to avoid
  opening a rate-limit gap during uncertain transport/database outcomes.
- A short Mongo transaction takes a common write gate, reads counts, and inserts
  the admission/audit. Conflicting transactions retry against current counts.
  RCON and webhooks are **outside** that retryable callback, so they cannot replay.
- Limits use an inclusive UTC timestamp cutoff. Per-server window settings apply
  to the same cross-server history. `autoLockout: false` records an alert-only trip;
  it is not reported as an override. `alertOnTrip` controls that window's alerts.
- Target duration/step/permanent/window checks retain #37 semantics and read actual
  punishment history. Pending admissions affect the admin rate barrier, not the
  player's offense ladder. Target-history updates by external/manual actions are
  not serialized by this bot's admission gate.
- Admission resolution has a 15-second deadline. A late database commit may reserve
  a slot after the caller received a timeout; the timed-out caller never dispatches.

## Overrides

A caller must explicitly confirm an override; a grant alone changes nothing.
Grants support `durationCap`, `permanent`, `perTargetWindow`, `perAdminWindow`,
and `bypassBanLimits`. Full bypass never exempts invalid input or failed lookups.
Role names resolve through configured role IDs and current guild membership,
including linked in-game/console admins. Role server scopes and override server
scopes both apply. Multiple selectors on one override entry are AND conditions;
separate matching entries combine their granular grants. A global request needs
sufficient grants on every affected server.

Every tripped barrier and explicit override request is stored with admin identity,
source, destinations, target, requested duration, observed count/cap, reason, and
whether a barrier was overridden. These events live in `moderation_policy_events`,
separate from punishment history/admin action stats: a denial is never a punishment.

## Audit notifications

Supply `postAudit: createPolicyWebhookPoster(resolveWebhookUrl)` using the normal
configured-channel resolver. Destinations prefer `audit`, then `overrides`, then
`punishments`. No configured channel means DB-only audit. Tokens/URLs are never
stored in policy records. User text is bounded/escaped and mentions are disabled.

A durable outbox starts a bounded sweep after admission. Also call
`policy.flushNotifications()` periodically and at startup to resume pending rows.
Sweeps handle at most 25 events; each webhook is bounded to five seconds. Failures
back off up to five minutes without holding up RCON. Successful channels are
remembered, so another channel's failure does not resend them. Delivery is
at-least-once after a crash; the audit UUID identifies duplicate notifications.

Validation uses fake RCON/webhook boundaries and transactional-store tests. A live
replica-set smoke test of concurrent admission and webhook delivery remains a
deployment check. No production moderation or external notification is used by tests.


## Global delivery ordering and reconciliation

Global and synchronized operations are serialized per player through destination-state and
GLOBAL-row persistence. Other players still fan out independently. `syncFromServer` requires
`occurredAt`, the original source event timestamp retained across retries; callers must not
substitute the retry time. A sync older than a newer observed operation or any newer persisted
receipt (confirmed or uncertain) is skipped, so after a restart an old release still cannot clear
a newer restriction whose reply timed out. This service is the single runtime owner of
global/sync operations.

Every receipt, GLOBAL-row and late-reconciliation write is bounded by `persistenceTimeoutMs`
(default 10 s), so a hung database call cannot stall a player's queue or `flush()`. A timed-out
receipt write is treated like a failed one (see below); a timed-out GLOBAL-row write is reported
as not recorded, but is still observed: if it lands later, destinations confirmed in the meantime
are added to that row's `appliedServerIds` (no second record or admin count). In-memory ordering for a player is dropped once that player has no queued work
and the event is older than 10 minutes; persisted receipts provide the ordering after that.

An outer timeout returns promptly, while a later definitive reply or matching punishment
broadcast settles that attempt. Confirmed delivery updates its destination receipt and the
GLOBAL row's `appliedServerIds` without incrementing punishment/admin counts. A definitive
failure removes only that attempt's uncertain receipt; a newer retry is preserved. Call
`flush()` to drain reconciliation already observed during shutdown. An uncertain send that never
settles keeps protecting the restriction through its receipt; it is never resent automatically.

If saving destination evidence fails, the result warns and this service refuses subsequent
operations for that player. Reconcile affected servers before restarting the service. This
prevents a transient storage failure from silently allowing a shorter follow-up restriction.

## Redelivery queue

With the `retryQueue` option (`MongoGlobalRetryStore`, collection `global_punishment_retries`),
`apply` and `syncFromServer` queue every destination the command provably never reached: a
server that was not connected, a deadline or client-queue timeout before the socket write, or a
send/lookup error before dispatch. Refusals and uncertain sends are never queued. One document
per `(operationId, serverId)` (unique), so the same operation is never queued twice. The reply
marks those servers "queued to retry".

`GlobalPunishmentService.redeliver` sends a queued destination under the original operation key:
no new admission, admin slot or punishment row. A confirmed redelivery adds the server to the
GLOBAL row's `appliedServerIds`, or writes that row once (same key and original date) if no server
had confirmed before; a sync records nothing. It runs in the player's queue with the same checks
as a live operation, and is dropped as superseded when a newer ban/unban (or mute/unmute) exists
for that player on that server or GLOBAL, a newer queued destination exists, or a newer receipt
was persisted. A temporary ban/mute is sent with only the time left until its original end,
rounded up to a minute (never `0`, which is permanent); if it already ended, the entry expires.
So a redelivery can never extend a punishment.

A destination is redelivered at most once. Before anything is sent, `redeliver` reconciles the
delivery evidence for the same `(operationId, serverId)`: a confirmed receipt resolves the entry
`applied` without sending (adding the server to the GLOBAL row), and an uncertain receipt
resolves it `uncertain`. Right before the socket write, the entry's `dispatchingAt` marker is
stored under the lease; if that write fails or the lease is gone, nothing is sent. An entry that
carries the marker without a confirmed receipt (a crash after sending, a lost receipt, a failed
resolve) is resolved `uncertain`, with a notice, and never resent; only an attempt that provably
sent nothing clears the marker. This applies to unban/unmute exactly as to ban/mute.

`startGlobalPunishmentRetry` (`global-retry.ts`) drives it. A server's `stateChange` to connected
makes its entries due at once; a bounded sweep every `retryQueue.backoffMs` retries due entries for
connected servers; one sweep runs at start. Each entry is leased while it runs, so overlapping
triggers never redeliver it twice. `retryQueue` maps as follows: `enabled: false` queues nothing
and starts nothing; `maxAttempts` counts attempts on a connected server (waiting for a
disconnected one is free); `backoffMs · 2^(attempts − 1)` between attempts; `ttlHours` is the
retry deadline. An entry past it is never sent: `reconcileExpired` reads the same delivery evidence
`redeliver` reconciles first, so a confirmed receipt resolves it `applied`, an uncertain receipt or
a dispatch marker without confirmation `uncertain`, and no evidence `expired`; if that read fails,
the entry stays leased and is reconciled again after the lease. An attempt that ends in an
unexpected error may have set the marker itself, so at `maxAttempts` the worker reads the stored
marker again rather than trusting the claim's copy, and resolves `uncertain` if it is set or
cannot be read. Resolved entries stay for audit and a TTL index removes them `ttlHours` after
resolution. `defer` and `resolve` land only for the lease holder and report whether they did; a
worker that lost its lease logs that and neither logs nor announces a resolution. Every
resolution is logged; `applied`, `exhausted`, `refused`, `uncertain` and `expired` also go to the
`notify` hook (`formatRetryNotice` builds escaped text), which an enabled worker requires (it
throws at start without one). A notification lost to a crash right after resolution is not
resent.

Composition (not wired in `src/bootstrap.ts` yet; that goes through the bootstrap queue): call
`store.initialize()`, pass the store as `retryQueue` to the one `GlobalPunishmentService`, start
the worker with that service, the `ServerManager`, `config` and a `notify` that posts to the
punishments channel, and `await worker.stop()` on shutdown before the manager stops.
