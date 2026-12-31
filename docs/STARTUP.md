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
Only the newest refresh can replace the live list. If an edit is saved but its refresh fails,
the command reports that distinction and keeps the last good filter. Retrying the same edit
reloads the list even when the database entry is already present or absent.
Grant `automod` (or `*`) to a Discord role without a `servers` restriction, since edits apply
to every server. Replies are ephemeral. Entries support a trailing `*` for prefix matching.

AutoMod keeps its reviewed local fallback for global ladder steps, and warning global steps use
the warning executor's existing fan-out. Neither goes through the global punishment service
below, so they do not gain durable retry or existing-ban reconciliation.

## Killstreak reports

Enable `servers[].killstreaks.enabled` and set `logChannels.killstreak` to send first blood,
configured milestones and ended streaks to Discord alongside the in-game announcements.
Reports use the existing bot client, with mentions disabled; the bot needs View Channel and
Send Messages in the configured channel. Missing channels and disabled servers send no reports.
A Discord failure does not suppress the in-game announcement, and an RCON failure does not
suppress the Discord report. See [Configuration changes](CONFIG-MIGRATION.md) for shutdown limits.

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

## Global punishments

The runtime builds one global punishment service, shared by `/globalban`, `/globalmute`,
`/globalunban`, `/globalunmute`, `syncServerPunishments`, global ban appeals and the redelivery
queue, so every global operation on a player runs in one queue. Servers with
`ignoreGlobalPunishments` neither receive nor send global punishments. Set
`rcon.punishmentActor` on every server so the bot's own fan-out broadcasts are matched instead of
logged again. A global ban or mute takes one moderation policy admission for all its servers.

- `syncServerPunishments` (default `false`): a ban, mute, unban or unmute an in-game admin makes
  on one server is copied to the other servers. Each punishment broadcast gets one idempotency
  key, so a re-delivered broadcast is recorded and copied once. The bot's own punishments are
  never copied. While it is off, broadcasts are only recorded. **With sync on, every server needs
  `rcon.punishmentActor`:** without it, the bot's own copy on server B cannot be matched, so it
  is logged as an in-game admin action on B.
- `globalPunishments.retryQueue` (on by default): servers a command provably never reached are
  queued in `global_punishment_retries` and redelivered later. Startup builds that collection's
  indexes before Discord login; a failure stops startup. The worker starts once RCON is up and
  posts every resolution except `superseded` to that server's `logChannels.punishments` (a server
  without one only logs it, and startup warns about it). Shutdown stops the worker with command
  intake; a running sweep finishes within the four-second command drain, before RCON closes.
  With `enabled: false` nothing is queued and the worker does not start.

## Ban appeals

When enabled, startup creates the appeals lock index before Discord login. An index failure
stops startup so the database guards cannot be bypassed. After login the bot ensures the
pinned panel exists and reconciles orphan ticket channels; failures in either Discord step
are logged and startup continues. Both steps share a 30-second startup deadline: if they take
longer, a warning is logged, startup continues, and reconciliation stops after its current
step, so the next startup deletes any orphans that remain. A stop request ends them the same
way. Appeal controls become available after startup completes.
Disabled controls receive an explicit unavailable reply. During shutdown, new interactions
are refused and accepted interactions share the existing four-second command drain before
RCON, Discord and MongoDB close. If that deadline expires, check the saved appeal and live
ban list before retrying an uncertain approval.

Off by default. To turn it on, add a top-level `appeals` block:

```json
"appeals": {
  "enabled": true,
  "channel": "<panel channel id>",
  "category": "<ticket category id>",
  "cooldownHours": 72
}
```

- `channel`: the text channel that holds the pinned **Appeal a ban** message. Players need
  View Channel there.
- `category`: where each appeal gets its own private channel. Only the player, the bot and
  roles with the `appeals` permission can see it.
- `cooldownHours` (default 72): how long to wait after a denied appeal before appealing that
  ban again. The denied Discord account always waits. The whole ban waits only when the denied
  account is linked to the banned player, so an unlinked account cannot lock the real player
  out by getting its appeal denied.
- Permissions: add `appeals` to a role's `commands` to see and decide tickets. Approving also
  needs `unban` (or `globalunban` for a global ban). A role with `servers` covers only those
  servers' bans, and global bans need an unscoped role. Roles are fetched fresh on every click.
  Nobody can decide their own appeal, or an appeal for the player linked to their account.
- Bot permissions: View Channel, Send Messages, Embed Links and Pin Messages in `channel`, and
  Manage Channels plus Manage Roles in `category`, so it can create and delete channels with
  permission overwrites.
- Approving needs `rcon.punishmentActor` on the banned server (see Punishment attribution).
  Without it, approval sends nothing and the appeal stays open.
- Guards: one open appeal per ban, at most 3 open appeals per Discord account, and no ticket
  unless the player has an active ban in the punishment history. If the banned player has
  linked a Discord account, only that account can appeal; a Discord account linked to a
  different player cannot appeal at all. Each guard is a unique key in the appeal's `locks`, so
  MongoDB enforces it even for simultaneous requests or several bot instances.
- Approving unbans through the moderation policy check and the punishment service, so the unban
  is attributed to the reviewer, audited, and its broadcast is echo-matched. Only `unban <PlayFab
  ID>` and `banlist` are sent; appeal text never reaches RCON.
- Approving a global ban (needs `globalunban`) runs one global unban through the shared global
  punishment service, recorded once as a GLOBAL row attributed to the reviewer. It is `approved`
  only when every server that takes global punishments confirms and the row is written. A
  refused, unconfirmed or queued server leaves it `unknown` and names those servers; check their
  ban lists as described below. The appealed ban is re-checked in the player's global punishment
  queue, right before the unban is sent: if another global ban or unban for that player landed
  first, nothing is sent and the appeal is `failed` ("The global ban changed before dispatch").
- Tickets: a Discord category holds at most 50 channels, and appeals fail with "Could not create
  your appeal ticket" once it is full. After a decision, the outcome message has a **Close
  ticket** button that deletes the channel (appeals permission needed). On startup the bot
  deletes ticket channels that no appeal owns, for example after a crash mid-creation.
- `/history` for a player lists their latest appeals.

### Reconciling an unknown approval

An approval whose result could not be confirmed ends as `unknown`: the unban may or may not have
happened. An approval interrupted by a crash or restart is marked `unknown` the next time
anyone touches it after 10 minutes. An `unknown` appeal keeps its ban locked so nobody
re-appeals a ban that may already be lifted. It does not count against the player's 3 open
appeals. Its ticket buttons no longer work. To resolve one:

1. Run `banlist` on that server and check `/history` for the player.
2. In the `ban_appeals` collection, find the row by `id` (in the ticket channel's topic) and set
   `status` to `approved` (the ban is gone) or `failed` (it is still there), set `active` to
   `false`, and unset `locks`:
   `db.ban_appeals.updateOne({ id: "<id>", status: "unknown" }, { $set: { status: "approved", active: false }, $unset: { locks: 1 } })`.
3. If the ban was lifted but `/history` shows no unban, note it in the audit channel so the
   record can be corrected. Then tell the player in the ticket and delete the channel.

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

SIGINT/SIGTERM first close Discord, in-game and map-vote command intake and detach AutoMod
and killstreak intake. In-flight commands, warning mutations, AutoMod work, killstreak reports
and punishment reports get up to four seconds
to finish while RCON, punishment listeners, Discord and MongoDB remain available. Cleanup then
stops status updates and RCON, detaches listeners and stops feature services. The activity feed
detaches its listeners, drops leaves still held for a map change and drains queued posts.
Cleanup then drains remaining punishment reports, stops policy audit retries and drains a final
bounded batch, clears shared hooks, closes Discord and disconnects MongoDB.
Cleanup shares an eight-second budget beneath the process handler's ten-second deadline.
A timeout is logged, makes shutdown fail, and still allows the remaining cleanup steps to run.
It does not cancel an already-dispatched command or database operation; uncertain actions still
need reconciliation. Partial startup uses the same cleanup path.

Tests substitute external I/O. No live database, Discord guild, PlayFab account or game server
was contacted to validate this wiring. Deployment still needs a live smoke test.

### Additional review follow-ups

AutoMod ignores outdated word-list snapshots. A saved edit whose reload fails reports that
the live filter was not refreshed; retrying the edit reloads it. Entries normalize whitespace,
must contain matchable text, and prefixes need at least three characters before `*`.
Unsupported player IDs are skipped before persistence or enforcement until PlayFab identity
resolution is available. A missing punishment actor produces a startup warning. AutoMod
alerts include the server, source text, count and duration with Discord text escaped.

RCON free-text paths share Unicode-aware control/delimiter removal and code-point length limits.
Automated kick acknowledgments accept `succeeded` or `processed successfully`; timed
punishments require `processed successfully`, matching in-game moderation.

## Scheduled announcements and rotating MOTD

Per-server `servers[].announcements` settings configure scheduled in-game broadcasts and a
rotating MOTD:

- `enabled` (default `false`): enables scheduled and event-triggered messages for that server.
- `intervalMinutes` (default `15`, `1`–`1440`): positive integer cadence in minutes for periodic `say` broadcasts.
- `order` (`"sequential"` | `"random"`, default `"sequential"`): rotates in order (wrapping
  around) or randomly (avoiding back-to-back repeats when more than one message exists). The
  sequential position is saved per server in MongoDB (`server_announcement_rotations`), so a
  restart resumes at the next message instead of message 1. If that position can't be loaded or
  saved, the bot logs a warning and keeps rotating in memory (a failed load starts at message 1).
- `messages` (default `[]`, up to `50` entries): seed message list validated against the
  200-character RCON limit. Once a server's list is edited via `/announcements`, the saved MongoDB
  record (`server_announcements`) replaces `config.json`'s `messages` across restarts (later
  edits to `messages` in `config.json` for that server are ignored).
- `onJoin` (optional): welcome message sent via `say` when a player joins (`{player}` substitutes
  up to 32 sanitized characters, and the rendered line is capped to 200 characters at send time —
  keep templates under ~170 characters if you use `{player}` to avoid trailing truncation). Uses a
  60-second per-player cooldown so join/leave flaps do not spam chat. The cooldown lives in memory
  only, so a player who rejoins within 60 seconds of a welcome sent just before a bot restart is
  welcomed once more (players already online when the bot restarts are not welcomed). Mordhau RCON has no
  private-message transport, so join welcomes broadcast via `say`.
- `onMatchStart` (optional): message sent via `say` when `matchstate` transitions into
  `in_progress`.
- `sendWhenEmpty` (default `false`): skips scheduled and `onMatchStart` broadcasts when 0 players
  are online unless set to `true`.

Discord admins with role access run `/announcements` (`list`, `add`, `remove`, `reorder`) per
server (up to 50 stored messages per server). Edits persist to the `server_announcements` MongoDB
collection and update the live service immediately without a restart; messages that are empty or
exceed 200 characters after `sanitizeRconFreeText` are rejected at add time.

When at least one server enables announcements, startup loads saved lists and attaches the
announcement listeners before RCON connects. When all servers have announcements off or
omitted, this startup read is skipped; commands load each saved list on first use. A
database load failure stops startup and clears the command hook; it never silently substitutes
config seeds for a saved list. The scheduler and `/announcements` share the same live service.

Timers start only while a server is connected, clear on disconnect, and schedule one fresh
interval on reconnect with no catch-up burst. Shutdown refuses new commands and immediately
clears announcement timers and listeners. Accepted sends have up to three seconds to drain
while RCON remains open, within the application's existing four-second command drain.
A late send completion cannot restart the scheduler. Servers with announcements disabled or
omitted do not broadcast; admins can still manage their saved lists.

## Mod watch

A Mordhau server downloads its mods once, at boot. If that download fails (for example the host
restarts the server before its network is ready), the server runs without mods until someone
restarts it, and nothing on RCON says so. Per-server `servers[].modWatch` settings watch for it:

- `enabled` (default `false`), plus `gameHost`, `gamePort` and `expectedMods`, all required when
  enabled. `gameHost` and `gamePort` are the **game** address as the server browser lists it: the
  server's public IPv4 address and game port, not the RCON address. `serverDown.channel` is also
  required when enabled, because the alert is posted there.
- Every 5 minutes the bot reads Mordhau's PlayFab server listing (it needs `PLAYFAB_CUSTOM_ID`) and
  compares the server's listed mod count with `expectedMods`.
- After two checks in a row with fewer mods, it posts one alert in `serverDown.channel`, pinging
  `serverDown.pingRoles`, and logs `mod_watch_alert`. An alert that could not be posted is retried
  on the next check.
- It alerts once per server boot. It can alert again after the listing is healthy, or after the
  server's listed run time drops (a restart).
- The count is kept in memory only. If the bot itself restarts while a server is still missing
  its mods, the alert is posted again two checks later.
- A server missing from the listing, a failed listing read, or a listing entry that does not say
  which mods the server runs never alerts; `serverDown` covers outages. "No mods" is read only
  from an entry with a mod list, or with no mod list and `IsModded` false, which is how Mordhau
  lists a server without mods.

The bot only alerts. It cannot restart a server.

## Startup smoke test

Run `npm run smoke` (also executed in CI on every PR) to boot the real `createApplication` /
`createRuntimeServices` graph end-to-end with zero secrets, live servers, or real Discord access:

- **Fake RCON:** two local TCP `FakeMordhauRconServer` instances (`src/__tests__/smoke/fake-rcon-server.ts`) speaking the real RCON wire protocol (`Auth`, `listen`, `info`, `playerlist`, `adminlist`, `getmatchduration`, `say`, `kick` with broadcast echo).
- **MongoDB:** an in-memory `MongoMemoryReplSet` replica set via `mongodb-memory-server` (supporting transactions).
- **Fake Discord:** `FakeDiscordBoundary` (`src/__tests__/smoke/fake-discord.ts`) intercepting gateway login, REST command registration/posts, webhooks, and PlayFab HTTP calls while rejecting any unexpected external network requests.

The smoke test verifies startup/listener attachment, Discord + in-game command registration, activity-feed joins, chat relay + AutoMod infraction handling, `!timeleft` round-trip, `/kick` round-trip with echo deduplication, and clean `SIGTERM` shutdown within the 10 s deadline with zero unhandled rejections or leftover listeners. Unit tests continue to substitute external I/O; deployment still needs a live check against real servers.
