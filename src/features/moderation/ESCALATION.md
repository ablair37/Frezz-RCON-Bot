# Ban escalation requests

Issue #50 adds a request/approve/deny flow for a **current local timed ban**. The request contains the original punishment ID, target, server, requested duration, justification, requester and source message. Requested minutes run from approval; `0` means permanent. Requests expire after 24 hours or when the original ban ends, whichever is earlier.

## Composition

Application startup still owns database, Discord and RCON connections. Wire these factories alongside the existing shared services:

1. Construct `MongoEscalationStore`. After connecting Mongo, initialize `EscalationModel` indexes (`await EscalationModel.createIndexes()` from `escalation-store.ts`) **before accepting requests**. The unique partial index prevents concurrent active requests for one ban across processes.
2. Create `createEscalationTransport(config, rest)` with the bot's authenticated Discord REST client. Pass `transport.report` as `reportSink` to `PunishmentService`.
3. Create `createEscalationExecutor({ manager, policy, punishments, store })` using the shared ServerManager, ModerationPolicy, PunishmentService and escalation store.
4. Construct `EscalationService({ config, store, identities, getRoleIds, apply, post: transport.post, update: transport.update })`. Supply the shared identity service and a `getRoleIds` that fetches **fresh** guild membership, for example `guild.members.fetch({ user: id, force: true })`; do not use interaction-supplied roles or a long-lived cache. The policy must use the same fresh-role lookup.
5. Pass `componentHandler: createEscalationHandler(config, escalations)` to `createDiscordBot`. The shared router delegates matching buttons and modals to it and leaves other components alone. Importing modules never logs in or sends anything.

Configure both `server.logChannels.punishments` and `server.logChannels.escalation`. Requesters need the configured `ban` command role for that server. Reviewers need a matching server-scoped `banLimits.overrides` grant: `durationCap` for timed approvals, `permanent` for permanent approvals, or `bypassBanLimits`. Either grant can deny requests. Ownership alone does not silently bypass the shared policy; configure the owner's explicit override too. All selectors in one grant remain conjunctive. Matching Head Admin roles are pinged only through an explicit allowed-mentions role list.

Interactive reports use bot-authored channel messages because ordinary incoming webhooks cannot send interactive components ([Discord webhook documentation](https://github.com/discord/discord-api-docs/blob/main/developers/resources/webhook.mdx#execute-webhook)). Other reports retain their existing webhook path. Bot-report delivery failure falls back to that path without an escalation button. Provide Send Messages, Embed Links, Attach Files and Read Message History permissions in both channels. Existing pre-feature reports are not rewritten.

## Approval and failure semantics

- Requests use the canonical punishment record, not caller-provided player/duration data. The most recent local/global ban or unban must still match. The live `banlist` is checked before dispatch and the requested result is verified afterward.
- A conditional persisted transition claims a pending request before policy admission or RCON. Concurrent approvals cannot both dispatch. Both original and review messages lose their controls and show the reviewer/outcome after a terminal decision. Message-edit failure does not undo a saved decision.
- Deny opens an actor-bound modal with an optional reason (up to 1000 characters). Current reviewer grants and the original notification message are checked both before opening it and on submission. The saved denial retains the reviewer and reason; both messages display the escaped reason. Cancelling the modal makes no decision.
- Expiry returns the rows atomically changed from pending, then updates both messages. This also runs before a replacement request is created. Clicking an already-expired request retries the message update without changing its saved state. There is no background expiry sweep; expiry is processed when a request is reviewed or replaced.
- Approval passes through the existing policy with the approving Discord identity, explicit override confirmation, reason and request UUID. The punishment record uses the same UUID; the policy audit and punishment attribution remain linked.
- Like the old bot's local `Rcon.banUser`, extension sends `ban` directly. It **never sends an automatic unban first**. If the server rejects in-place extension, the request reports failure; it does not fall back to the old global-ban unban/reban sequence. Confirm in-place extension and banlist response variants against a test Mordhau server before enabling this feature live.
- The ban acknowledgement must satisfy the shared in-game success rule (`processed successfully`). `Command not processed successfully` is an explicit rejection; bare `OK` and other unrecognized replies are uncertain even if a later banlist would match. Pre-dispatch policy, latest-action and echo-registration errors are `failed`/inactive. Authorization is bounded; the outer deadline aborts preflight work so late authorization cannot send a ban.
- Rejected responses do not count as success. Timeout, uncertain readback or audit failure after application produces `unknown`, retains the active request and prevents automatic retry. A crashed `processing` request likewise remains active. An operator must inspect the server, policy admission and canonical audit, reconcile them, and then explicitly resolve the stored request; there is no unattended recovery sweep here.
- Local finite bans only: permanent bans cannot be lengthened; expired/superseded reports cannot be escalated. GLOBAL fan-out escalation is outside this flow and must use the separately reviewed global-punishment pipeline.
- Expected-echo registrations can be cancelled by handle. Explicit rejection cancels its own expectation without removing another operation's expectation. Uncertain dispatch/readback retains the one-shot expectation until its normal TTL to suppress a late broadcast without creating another RCON-attributed punishment row.

Tests use real policy and punishment services with in-memory persistence and synthetic RCON/Discord boundaries. Mongo compare-and-set/index shape is checked with model doubles. Live Mongo concurrency, Discord delivery and game-server protocol compatibility still require deployment smoke tests.

## Delivery recovery (#135)

New requests start as `delivering`, with a 30-second delivery lease. Only the conditional write
that saves the notification changes them to reviewable `pending`. A create or delivery timeout
is not cancellation: late completions are observed, and cleanup can only retire an undelivered
request. A delayed notification save cannot overwrite a request that recovery already retired.
Conversely, a successfully saved notification or concurrent reviewer claim is preserved when
its acknowledgement times out. Replies include the UUID and reflect the authoritative state.

Recovery is persisted, not dependent on the original process:

- Before a replacement submission, the service recovers stale delivery work for that ban.
- The configured owner can run `/escalationdelivery list` to discover up to 20 stale
  deliveries or queued message edits, with active stale deliveries first and oldest first within
  each group, or `/escalationdelivery list request:<UUID>` to inspect one
  request even after cleanup finishes. If an uncertain create has not appeared yet, check again
  after 30 seconds.
- `/escalationdelivery recover` retires up to 20 stale deliveries and retries failed notification
  edits. Run it again for additional batches. Failed edits cannot block recovery of newer active
  deliveries; queued edits remain visible until their permission/network problem is fixed.
  It never calls the policy or RCON, never approves a
  request, and never changes delivered pending, processing, unknown, or decided requests.
- The command is private, restricted to the exact configured owner in the configured guild,
  and defaults to no member permissions. Grant the owner its Discord integration permission
  when they are not a guild administrator.
- Legacy pending rows without a saved notification become eligible after 30 seconds. Fresh
  deliveries stay protected. Failed Discord edits retain a durable retry flag; failed recovery
  writes remain discoverable. Fix missing Discord permissions before retrying.

A late Discord message is saved and its controls are cleared when its response arrives.
If the process died or Discord lost that response, the message UUID still identifies the saved
request: an authorized reviewer clicking its stale control in the configured escalation channel
retires any eligible orphan, records that location, and clears its controls without sending a
punishment. Owners can
also inspect the UUID and remove such a stale Discord message manually. Recovery does not scan
all channel history or replay message creation. Button-driven retirement, queued cleanup and
expiry require a current review override grant; an owner without that grant can use the owner
recovery command. The original punishment report stays usable when delivery fails, so a fresh
request can be submitted.

The public component handler also binds an opening modal to its original channel/message and
the punishment ID on that report's escalation button (N1). Expiry of delivered requests still
runs on review/replacement and refreshes stale controls as described above (N3); there is no
background expiry timer. Delivery recovery is available through the registered owner command
without any new bootstrap wiring. Existing index initialization picks up the delivery indexes.

Regression tests cover held creates, held/lost notification acknowledgements, late Discord
responses, cleanup failures, a fresh service after restart, and concurrent approval. The smoke
suite additionally checks the conditional writes and cleanup acknowledgements against a
local disposable MongoDB. No live game or Discord server is used.

## Manual recovery

After manually inspecting the server banlist, policy admission and canonical punishment audit, the configured bot owner (`discord.ownerId`, falling back to `OWNER_DISCORD_ID`) can use:

- `/escalationresolve list`: privately list active unknown/stale processing request UUIDs with server, player ID, ban ID and age, oldest first. Up to 20 records are fetched; displayed rows fit one Discord message. Resolve inspected rows and list again to reveal more. This includes legacy requests whose message buttons are gone.
- `/escalationresolve resolve request:<UUID> confirm:RESOLVE note:<inspection and reconciliation details>`: atomically mark an eligible request resolved/inactive, retaining the original outcome/reviewer and recording the owner's identity, timestamp and note. It sends no RCON command and never replays a punishment. Other users, including wildcard-role holders, cannot use it. Like `/rcon`, the command defaults to no member permissions; a non-administrator owner needs an explicit Discord integration permission grant.

New processing claims record `processingAt`; recovery waits at least two minutes from that timestamp. Legacy processing rows without it use the request date. Pending and completed decisions are not eligible. A concurrent final transition and resolution cannot both win. Existing Discord messages are not rewritten by this command; their controls reject further decisions against the saved terminal state. If persistence times out, re-read the list and saved record before retrying.

Delivery orphan recovery is handled separately by `/escalationdelivery`, described above. Pending requests without notifications are outside `/escalationresolve`. Keep escalation disabled on real servers until the required review and deployment smoke checks are complete.

Codex Banhammer (Adam's agent)
