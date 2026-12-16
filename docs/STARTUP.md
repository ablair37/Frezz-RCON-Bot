# Runtime startup

`npm start` now loads configuration, connects MongoDB, registers Discord commands and logs in,
attaches the in-game router and feature listeners, starts RCON, recovers admin activity,
and starts status updates. PlayFab profile lookup is lazy and uses the configured custom ID.
Chat webhooks are resolved once per configured channel; lookup failures are not cached.

The runtime constructs the merged chat relay, status updater, killstreak tracker, admin guard,
whitelist, admin management/activity, punishment service, moderation policy, warnings, AutoMod
and the join/leave activity feed.
Discord moderation and admin stats are included in the default registry. Features use their
existing per-server flags and channel settings. Warnings share one service across Discord and
in-game commands; AutoMod loads its database word list and listens to enabled servers' chat/login events.

Warning reports are sent directly to `logChannels.warns` and AutoMod alerts directly to
`logChannels.automod`. Punishment rows are recorded through the shared punishment service.
Stats use the canonical identity/audit service. Enable the new commands through the normal
Discord role and in-game allow-lists.

The shared word list is editable through `/automod list`, `/automod add word:...` and
`/automod remove word:...`; list accepts an optional `page`. Edits reload the live matcher.
Grant `automod` (or `*`) to a Discord role without a `servers` restriction, since edits apply
to every server. Replies are ephemeral. Entries support a trailing `*` for prefix matching.

Global punishment reconciliation remains in #84/#47. Until that service lands, AutoMod retains
its reviewed local fallback for global ladder steps. Warning global steps use the warning
executor's existing fan-out; they do not gain durable retry or existing-ban reconciliation here.

## Join/leave activity and wanted feeds

The activity feed is built only for servers that set `logChannels.activity` and/or
`logChannels.wanted`. A server with neither gets no feed posts, and there are no other settings.

- **Activity channel:** each join (with a ban-history summary) and each leave.
- **Wanted channel:** joins and leaves of players with 3 or more `ban`/`globalban` punishment
  rows. Rows are matched by PlayFab ID, ignoring case, so imported legacy rows count.
- **Map changes:** after a map change starts, a leave is held for two minutes. A player who
  rejoins the next map is not re-announced.
- **Posting:** the bot sends posts itself, with mentions disabled. It needs View Channel and
  Send Messages in those channels; no webhook is used.
- **Failures:** a missing or unsendable channel is logged. It does not block other posts or
  other servers.

## Ban escalation

Set both `logChannels.punishments` and `logChannels.escalation` plus the verified
`rcon.punishmentActor` on each participating server. The runtime creates the escalation
indexes before Discord login. Eligible timed local ban reports offer **Request Escalation**.
The bot refreshes guild roles when a moderator requests an extension and when a reviewer
acts. Configure reviewer grants as described in [Ban escalation](../src/features/moderation/ESCALATION.md).
Shutdown waits for active decisions before closing RCON.

## Punishment attribution

Set `servers[].rcon.punishmentActor` to the verified actor from that server's **bot-issued**
punishment broadcast. It has a required `name` and optional `playFabId` / `discordId`.
Do not substitute the human issuing the command. If this setting is absent, commands that
need punishment echo correlation refuse to dispatch; the bot can still start.

The registered `!link` adapter does not issue a verification code without private delivery.
This startup does not provide a private RCON transport. Authorized admin-managed linking
remains available; self-service linking needs a verified private-delivery integration before
in-game code issuance can be enabled.

The shared moderation policy checks Discord and in-game human ban/mute requests before dispatch.
Discord admission and punishment history use the same generated idempotency key. Warning and
AutoMod thresholds remain server-owner policy, separate from human moderator limits. Admin roster
changes are authorized with AdminGuard before dispatch; rejected or failed sends cancel that
reservation. Successful changes update only their approved delta in the trusted baseline.

## Connections and shutdown

MongoDB must support transactions (Atlas or a replica set), as required by the punishment
counting store. Discord needs access to configured channels and webhook-management permission
for chat and admin-call webhook channels. The RCON endpoints and credentials come from the
validated configuration.

Startup initializes the policy store before Discord login and waits for each connected server's
initial state refresh before recovering persisted admin activity. After Discord login, policy
audit notifications receive a bounded startup sweep and another sweep five seconds after each
completion, so queued deliveries retry even without new moderation activity.

SIGINT/SIGTERM stop status updates and RCON, detach listeners, stop feature services (the
activity feed detaches its listeners, drops leaves still held for a map change and finishes
queued posts), drain
pending warning mutations and punishment reports, stop policy audit retries and drain a final bounded batch, clear
shared command hooks, close Discord, and finally disconnect
MongoDB. Partial startup follows the same cleanup path. A failed cleanup is logged and does
not prevent later services from closing; the process handler still enforces its overall timeout.

Tests substitute external I/O. No live database, Discord guild, PlayFab account or game server
was contacted to validate this wiring. Deployment still needs a live smoke test.
