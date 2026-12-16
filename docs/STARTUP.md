# Runtime startup

`npm start` now loads configuration, connects MongoDB, registers Discord commands and logs in,
attaches the in-game router and feature listeners, starts RCON, recovers admin activity,
and starts status updates. PlayFab profile lookup is lazy and uses the configured custom ID.
Chat webhooks are resolved once per configured channel; lookup failures are not cached.

The runtime constructs the merged chat relay, status updater, killstreak tracker, admin guard,
whitelist, admin management/activity, punishment service and moderation policy. Features use
their existing per-server flags and channel settings. Features still in open PRs are not
constructed by this change.

## In-game moderation identity

Set `servers[].rcon.punishmentActor` to the verified actor from that server's **bot-issued**
punishment broadcast. It has a required `name` and optional `playFabId` / `discordId`.
Do not substitute the human issuing the command. If this setting is absent, commands that
need punishment echo correlation refuse to dispatch; the bot can still start.

The registered `!link` adapter does not issue a verification code without private delivery.
This startup does not provide a private RCON transport. Authorized admin-managed linking
remains available; self-service linking needs a verified private-delivery integration before
in-game code issuance can be enabled.

The shared moderation policy checks durations and admin limits before dispatch. Admin roster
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

SIGINT/SIGTERM stop status updates and RCON, detach listeners, stop feature services, drain
pending punishment reports, stop policy audit retries and drain a final bounded batch, clear
shared command hooks, close Discord, and finally disconnect
MongoDB. Partial startup follows the same cleanup path. A failed cleanup is logged and does
not prevent later services from closing; the process handler still enforces its overall timeout.

Tests substitute external I/O. No live database, Discord guild, PlayFab account or game server
was contacted to validate this wiring. Deployment still needs a live smoke test.
