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

## Ban appeals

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
- `cooldownHours` (default 72): how long a ban must wait after a denied appeal before it can
  be appealed again.
- Permissions: add `appeals` to a role's `commands` to see and decide tickets. Approving also
  needs `unban` (or `globalunban` for a global ban). A role with `servers` covers only those
  servers' bans, and global bans need an unscoped role. Roles are fetched fresh on every click.
- Bot permissions: View Channel, Send Messages, Embed Links and Pin Messages in `channel`, and
  Manage Channels plus Manage Roles in `category`, so it can create channels with permission
  overwrites.
- Guards: one open appeal per ban, at most 3 open appeals per Discord account, and no ticket
  unless the player has an active ban in the punishment history. A Discord account linked to a
  different player cannot appeal.
- Approving unbans through the moderation policy check and the punishment service, so the unban
  is attributed to the reviewer, audited, and its broadcast is echo-matched. Only `unban <PlayFab
  ID>` and `banlist` are sent; appeal text never reaches RCON. Global bans stay open until the
  global unban path (#118) is wired in.
- The bot does not close or delete tickets. Staff remove them when they are done.
- `/history` for a player lists their latest appeals.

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

SIGINT/SIGTERM first close Discord, in-game and map-vote command intake and detach AutoMod intake.
In-flight commands, warning mutations, AutoMod work and punishment reports get up to four seconds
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
  around) or randomly (avoiding back-to-back repeats when more than one message exists).
- `messages` (default `[]`, up to `50` entries): seed message list validated against the
  200-character RCON limit. Once a server's list is edited via `/announcements`, the saved MongoDB
  record (`server_announcements`) replaces `config.json`'s `messages` across restarts (later
  edits to `messages` in `config.json` for that server are ignored).
- `onJoin` (optional): welcome message sent via `say` when a player joins (`{player}` substitutes
  up to 32 sanitized characters, and the rendered line is capped to 200 characters at send time —
  keep templates under ~170 characters if you use `{player}` to avoid trailing truncation). Uses a
  60-second per-player cooldown so join/leave flaps do not spam chat. Mordhau RCON has no
  private-message transport, so join welcomes broadcast via `say`.
- `onMatchStart` (optional): message sent via `say` when `matchstate` transitions into
  `in_progress`.
- `sendWhenEmpty` (default `false`): skips scheduled and `onMatchStart` broadcasts when 0 players
  are online unless set to `true`.

Discord admins with role access run `/announcements` (`list`, `add`, `remove`, `reorder`) per
server (up to 50 stored messages per server). Edits persist to the `server_announcements` MongoDB
collection and update the live service immediately without a restart; messages that are empty or
exceed 200 characters after `sanitizeRconFreeText` are rejected at add time.

Timers start only while a server is connected, clear on disconnect, and schedule one fresh
interval on reconnect with no catch-up burst. `AnnouncementService.stop({ timeoutMs })` clears
all timer handles, detaches manager listeners, and awaits in-flight sends within `#129`'s
bounded shutdown budget. Startup wiring in `src/bootstrap.ts` is queued separately on #131.

## Startup smoke test

Run `npm run smoke` (also executed in CI on every PR) to boot the real `createApplication` /
`createRuntimeServices` graph end-to-end with zero secrets, live servers, or real Discord access:

- **Fake RCON:** two local TCP `FakeMordhauRconServer` instances (`src/__tests__/smoke/fake-rcon-server.ts`) speaking the real RCON wire protocol (`Auth`, `listen`, `info`, `playerlist`, `adminlist`, `getmatchduration`, `say`, `kick` with broadcast echo).
- **MongoDB:** an in-memory `MongoMemoryReplSet` replica set via `mongodb-memory-server` (supporting transactions).
- **Fake Discord:** `FakeDiscordBoundary` (`src/__tests__/smoke/fake-discord.ts`) intercepting gateway login, REST command registration/posts, webhooks, and PlayFab HTTP calls while rejecting any unexpected external network requests.

The smoke test verifies startup/listener attachment, Discord + in-game command registration, activity-feed joins, chat relay + AutoMod infraction handling, `!timeleft` round-trip, `/kick` round-trip with echo deduplication, and clean `SIGTERM` shutdown within the 10 s deadline with zero unhandled rejections or leftover listeners. Unit tests continue to substitute external I/O; deployment still needs a live check against real servers.
