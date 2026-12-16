# Runtime startup

`npm start` now loads configuration, connects MongoDB, registers Discord commands and logs in,
attaches the in-game router and feature listeners, starts RCON, recovers admin activity,
and starts status updates. PlayFab profile lookup is lazy and uses the configured custom ID.
Chat webhooks are resolved once per configured channel; lookup failures are not cached.

The runtime constructs the merged chat relay, status updater, killstreak tracker, admin guard,
whitelist, admin management/activity, punishment service, moderation policy, warnings, AutoMod and the\njoin/leave activity feed.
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

The activity feed posts each player join (with a ban-history summary from the punishments
collection) and leave to that server's logChannels.activity. Players with 3 or more
an/globalban records are also posted to logChannels.wanted. Both channels are optional
and independent: a server without one gets no posts for that feed, and a server with neither
gets nothing. There are no other settings. Leaves during a map change are held for two minutes
so players carried over to the next map are not re-announced. Posts are sent by the bot itself
with mentions disabled, so the bot needs Send Messages in those channels (no webhook).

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

SIGINT/SIGTERM stop status updates, stop the activity feed (detaching its listeners and\nfinishing queued posts), stop RCON, detach listeners, stop feature services, drain
pending warning mutations and punishment reports, stop policy audit retries and drain a final bounded batch, clear
shared command hooks, close Discord, and finally disconnect
MongoDB. Partial startup follows the same cleanup path. A failed cleanup is logged and does
not prevent later services from closing; the process handler still enforces its overall timeout.

Tests substitute external I/O. No live database, Discord guild, PlayFab account or game server
was contacted to validate this wiring. Deployment still needs a live smoke test.
