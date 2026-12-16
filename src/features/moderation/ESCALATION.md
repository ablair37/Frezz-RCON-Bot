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
- Rejected responses do not count as success. Timeout, uncertain readback or audit failure after application produces `unknown`, retains the active request and prevents automatic retry. A crashed `processing` request likewise remains active. An operator must inspect the server, policy admission and canonical audit, reconcile them, and then explicitly resolve the stored request; there is no unattended recovery sweep here.
- Local finite bans only: permanent bans cannot be lengthened; expired/superseded reports cannot be escalated. GLOBAL fan-out escalation is outside this flow and must use the separately reviewed global-punishment pipeline.
- Expected-echo registrations can be cancelled by handle. Explicit rejection cancels its own expectation without removing another operation's expectation. Uncertain dispatch/readback retains the one-shot expectation until its normal TTL to suppress a late broadcast without creating another RCON-attributed punishment row.

Tests use real policy and punishment services with in-memory persistence and synthetic RCON/Discord boundaries. Mongo compare-and-set/index shape is checked with model doubles. Live Mongo concurrency, Discord delivery and game-server protocol compatibility still require deployment smoke tests.
