# First run on test servers

This checklist is for a disposable Discord guild, Mordhau server and database. Use a
separate test bot. Do not copy the live Fred's Fights endpoints or credentials here.
Starting Frezz sends real commands to whatever you configure; only `config:check` is offline.

## 1. Gather the pieces

If you do not have the code yet, install Git and run these in a terminal:

```sh
git clone https://github.com/ablair37/Frezz-RCON-Bot.git
cd Frezz-RCON-Bot
```

If you already have it, open a terminal in the folder containing `package.json`.
Run the remaining commands from that folder.

- Node.js **22.13 or newer within version 22**, npm and this repository. Check `node --version`.
- A Discord test server you can manage, a separate bot application, and two tester accounts
  or volunteers: an operator and a non-admin game player.
- A test Mordhau server with working RCON, its host, RCON port and password. The RCON port
  is not necessarily the game port. Keep access limited to the bot host.
- A separate MongoDB Atlas **Free/M0** cluster or a test database on a replica set.
  A standalone MongoDB process is insufficient: moderation uses transactions.
- A test PlayFab custom ID; choose a new private identifier for this test deployment.

Create the Atlas test cluster, a database user and an IP access entry for the bot host,
following [Atlas's Free cluster guide](https://www.mongodb.com/docs/atlas/tutorial/deploy-free-tier-cluster/).
Copy its driver connection string into your local environment file later, with the credentials
and a test database name such as `frezz_test`. URL-encode special characters in URI credentials.

## 2. Prepare Discord

Create an application and bot through the [Discord Developer Portal guide](https://docs.discord.com/developers/quick-start/getting-started).
Use a **server/guild install** with `bot` and `applications.commands` scopes. Install it only
in your test guild. Save the application ID and bot token privately. Frezz uses the gateway;
you do not need an HTTP interactions endpoint, ngrok or the sample app from that guide.

The current client requests only the Guilds intent. It does not require Message Content,
Presence or the privileged Server Members intent for this setup.

Create these test channels; separate channels make missing deliveries easier to spot:

| Channel name you choose | Config setting under `servers[0]` | Bot permissions |
| --- | --- | --- |
| test-status | `status.channel` | View Channel, Send Messages, Embed Links, Read Message History |
| test-down | `serverDown.channel` | View Channel, Send Messages |
| test-chat | `logChannels.chat` | View Channel, Send Messages, Manage Webhooks |
| test-admin-calls | `logChannels.adminCalls` | View Channel, Send Messages, Embed Links, Manage Webhooks |
| test-punishments | `logChannels.punishments` | View Channel, Send Messages, Embed Links, Attach Files, Read Message History, Manage Webhooks |
| test-escalation | `logChannels.escalation` | View Channel, Send Messages, Embed Links, Attach Files, Read Message History |
| test-permanent | `logChannels.permanent` | View Channel, Send Messages, Embed Links, Attach Files, Manage Webhooks |
| test-activity / test-wanted | `logChannels.activity` / `wanted` | View Channel, Send Messages |
| test-automod / test-warns | `logChannels.automod` / `warns` | View Channel, Send Messages, Embed Links |
| test-audit / test-overrides | `logChannels.audit` / `overrides` | View Channel, Send Messages, Embed Links |
| test-killstreak | `logChannels.killstreak` | View Channel, Send Messages |

Apply permissions to the bot's role, including channel overrides. Human testers need
View Channel and Use Application Commands where they invoke slash commands. Make alert
roles mentionable if you want pings; you can leave pings off for the first run.

If you plan to test ban appeals (`appeals.enabled: true`), also create these guild-wide destinations:

| Channel / category you choose | Top-level config setting | Bot permissions |
| --- | --- | --- |
| test-appeals | `appeals.channel` | View Channel, Send Messages, Embed Links, Read Message History, Pin Messages |
| Test Appeals (category) | `appeals.category` | View Channel, Manage Channels, Manage Roles, Send Messages, Embed Links, Read Message History |

Create test roles corresponding to `Owner`, `Head Admin`, `Moderator` and optionally
`EU moderator` in the example. Turn on Discord's Developer Mode to copy the guild, channel,
role and user IDs. The JSON uses **invented** `100000000000000...` IDs; replace every retained ID.
Role names are labels: the IDs are what grant access. Give your operator the Owner role.
Set `discord.ownerId` to that operator's user ID for owner-only commands.

## 3. Fill in local files

From the repository directory, install dependencies and copy the examples. Only copy if you
do not already have local files; do not overwrite an existing setup.

```powershell
npm ci
Copy-Item .env.example .env
Copy-Item config.example.json config.json
```

On macOS/Linux, use `cp .env.example .env` and `cp config.example.json config.json` instead.
Both destination files are git-ignored. Never add them with `git add -f` or paste them into an issue.

### Environment file

Fill required values in `.env`; leave unused optional lines commented out, rather than blank.

| Variable | What to enter |
| --- | --- |
| `DISCORD_TOKEN` | The separate test bot's token. |
| `DISCORD_APP_ID` | That bot application's ID, not the guild ID. |
| `MONGODB_URI` | The test Atlas/replica-set connection string and database name. |
| `PLAYFAB_CUSTOM_ID` | A private custom identifier for this test deployment. |
| `RCON_PASSWORD_EU_1` | RCON password for the retained server with `id: "eu_1"`. |
| `RCON_PASSWORD_NA_1` | Required only if you keep the second example server. |
| `STEAM_API_KEY` | Optional Steam profile/avatar key. Omit when unused. |
| `OWNER_DISCORD_ID` | Optional owner ID fallback; `discord.ownerId` takes precedence. |
| `CONFIG_PATH` | Optional config file path; defaults to `config.json` from your working directory. |

For any renamed or added server, use `RCON_PASSWORD_` plus its uppercase ID. For example,
`test_1` requires `RCON_PASSWORD_TEST_1`. Environment variables already set in the shell take
precedence over `.env`; check your shell if an edit appears to have no effect.

The commented `SOURCE_MONGODB_URI`, `SOURCE_MONGODB_DB`, `SOURCE_JSON_DIR`,
`TARGET_MONGODB_URI` and `TARGET_MONGODB_DB` entries are for the separate legacy importer,
not normal startup. Leave them commented for this checklist. Do not import live history into
this test run; use synthetic test records if you later exercise the importer.

### Configuration file

Start with **one server**: delete the optional `na_1` object, keeping valid JSON commas.
`eu_1` is just a stable identifier, not a region requirement. The example uses reserved
documentation addresses `203.0.113.10`/`203.0.113.20`: replace them and port 27020 with your
test server endpoints. Remove the unused
`RCON_PASSWORD_NA_1` line from your local environment file if you removed that server.

Use double quotes, no comments and no trailing commas. This guide is the companion explanation
for the JSON. Unrecognized keys are rejected, so do not paste the legacy bot's config into it.

| Global key | Meaning / first-run choice |
| --- | --- |
| `discord.guildId`, `ownerId` | Test guild and operator user ID. |
| `discord.roles[].name`, `ids` | Local role label and the actual Discord role IDs that match it. |
| `discord.roles[].commands` | Command names without `/`; `*` grants every role-gated command. Owner-only checks still apply. |
| `discord.roles[].servers` | Optional allowed server IDs. Omit for all servers. |
| `discord.roles[].receiveMentions` | Whether this role receives configured admin alert pings. |
| `ingamePrefix` | Prefix for game chat commands, `!` in this guide. |
| `syncServerPunishments` | Cross-server punishment sync; leave `false` for initial single-server tests. When `true`, every server needs `rcon.punishmentActor` so the bot's own copies are matched (see [Startup](STARTUP.md)). |
| `adminListSaving.rollbackAdmins` | Whether AdminGuard rolls back unauthorized additions. Keep `false` initially; test alerts first. |
| `killstreaks.messages` | Kill count to announcement text; `{player}` inserts the player's name. |
| `automod.adminsBypass` | Admins bypass the matcher; use a non-admin test player. |
| `automod.infractionDecayDays`, `infiniteDurationScaling` | Infraction counting window and continued duration scaling; leave scaling off. |
| `automod.thresholds` | Each `at` count selects `action`, optional `message`, and `durationMinutes` for mute/ban actions. Example uses message, one-minute mute, kick, five-minute ban. |
| `warns.resetAfterDays`, `infiniteDurationScaling`, `thresholds` | Warning expiry and escalation. Example's second warning kicks; third bans for five minutes. |
| `banLimits.enabled`, `maxBanDurationMinutes`, `maxMuteDurationMinutes` | Human moderator duration limits; not the automated warning/AutoMod ladder. |
| `banLimits.banDurationCapsMinutes`, `muteDurationCapsMinutes` | Nondecreasing duration caps by offense number. |
| `banLimits.allowPermanent` | Whether permanent human punishments are allowed without an override. Keep `false`. A duration of `0` means permanent, not no punishment. |
| `banLimits.perTargetWindow.maxBans`, `maxMutes`, `windowHours` | Limit repeated human punishments against one player within a time window. |
| `banLimits.perAdminWindow.maxActions`, `windowMinutes`, `autoLockout`, `alertOnTrip` | Rate limit one human moderator, optionally lock out and notify. |
| `banLimits.overrides[]` | Match a configured `role`, `discordUserId` and/or `playfabId`, optionally limited to `servers`. All selectors in an entry must match. Remove the dummy PlayFab override unless you deliberately replace it. |
| Override `bypassBanLimits`, `durationCap`, `permanent`, `perTargetWindow`, `perAdminWindow` | Full or specific bypasses. Head Admin's duration/permanent grants also permit escalation review; keep these roles tightly assigned. |
| `globalPunishments.perServerTimeoutMs`, `maxConcurrency` | Global action time budget and parallel server count for the one global punishment service behind `/global*`, sync, global-ban appeals and redelivery. |
| `globalPunishments.retryQueue.enabled`, `maxAttempts`, `backoffMs`, `ttlHours` | Durable global redelivery queue settings (#183); on by default. Servers a command provably never reached are queued and retried; each resolution is posted to that server's `logChannels.punishments`. With `enabled: false` nothing is queued. |
| `appeals.enabled`, `channel`, `category`, `cooldownHours` | Ban appeals flow (#161/#176). Off by default in the example; set real `channel`/`category` IDs, enable, and grant a staff role `appeals` plus `unban` (or `*`) to test. |

| Per-server key | Meaning / first-run choice |
| --- | --- |
| `id`, `name` | Unique stable lowercase ID and unique display name. Update scoped roles/overrides if changing the ID. |
| `rcon.host`, `port`, `commandTimeoutMs` | Test RCON endpoint and command timeout in milliseconds. Password belongs in the environment only. |
| `rcon.punishmentActor.name`, optional `playFabId`, `discordId` | **Verified bot actor** from this test server's punishment broadcasts, not the human moderator. Replace the explicit `REPLACE...` name and dummy hex ID; omit optional IDs absent from the real broadcast. See the next section. |
| `ignoreGlobalPunishments` | Exclude this server from global actions. |
| `adminListSaving` | Enable admin-list monitoring for this server. |
| `adminGuard.pingRoles` | Alert role IDs; omit the setting to use its defaults. |
| `adminGuard.punishmentDebounceMs`, `punishmentGraceMs` | Duplicate-alert suppression and initial connection grace. |
| `adminGuard.ignoredPunishmentAdmins` | Trusted actor IDs only; do not put display names here. |
| `adminGuard.rollbackCooldownMs` | Minimum time between rollback attempts. |
| `saveAdminActivity` | Record admin sessions across login/logout and restart recovery (#160). |
| `teleportSystem` | Enable teleport on this server; also allow `tp` and `tpwith` in `ingameCommands`. |
| `automod` | Enable matching on this server; the shared word list starts empty. |
| `whitelist.enabled`, `kickOnlineOnEnable` | Initial whitelist mode and whether enabling kicks online outsiders. Leave disabled until you have added a tester. Stored server state can override this default. |
| `killstreaks.enabled`, `countBotKills` | Enable tracking; leave bot kills excluded unless testing them deliberately. |
| `status.channel`, `updateIntervalSeconds`, `showPlayerList`, `hideIpPort`, `country` | Status destination and display settings. Example hides address, shows players every 60 seconds, and displays the optional 2-letter ISO `country` flag (`US`, #141). |
| `mapVote.enabled`, `voteDurationSeconds`, `cooldownSeconds`, `initialDelaySeconds` | Enable voting and set its three timing windows. Wait for the initial delay before testing. |
| `mapVote.threshold`, `maps` | Fraction of online players needed to start voting; use map names supported by your test server. |
| `announcements.enabled`, `intervalMinutes`, `order`, `messages`, `onJoin`, `onMatchStart`, `sendWhenEmpty` | Scheduled in-game `say` broadcasts and rotating MOTD (#158/#186). Use a short `intervalMinutes` (e.g. `1`) when testing; once edited via `/announcements`, saved MongoDB messages replace `config.json`'s `messages`. Scheduled and `onMatchStart` broadcasts are skipped while 0 players are online unless `sendWhenEmpty` is `true`; the example ships `enabled: true` with sample text, so edit it first. |
| `serverDown.afterMinutes`, `channel`, `pingRoles` | Delay, destination and optional pings for server-down notifications. |
| `modWatch.enabled`, `gameHost`, `gamePort`, `expectedMods` | Optional alert when the server is listed with fewer mods than expected. Uses the game (not RCON) public IPv4 address and port, needs `PLAYFAB_CUSTOM_ID`, and posts in `serverDown.channel`. See "Mod watch" in `docs/STARTUP.md`. |
| `logChannels` | Channel IDs in the table above. Omit a key to disable that delivery destination. Escalation requires both punishments and escalation channels. |
| `banLimits` | Overrides selected global human-moderation limits for this server. Unset values inherit. |
| `ingameCommands` | Allowed canonical command names without `!`. An empty list permits none; command-specific admin checks still apply. |

### Verify how the server reports moderation

The example actor is deliberately a placeholder. Do not guess that it is the same as your
Discord account. With the test server operator, make one controlled, temporary punishment
through the test RCON connection and inspect that server's punishment broadcast. Record the
bot actor name and any actor IDs actually present, undo the test punishment, then configure
those values. If the broadcast has no actor, omit `punishmentActor` and set
`rcon.actorlessPunishments: true` only after verifying that server's direct success responses
for the commands being tested (for example, `Ban processed successfully`). An actorless broadcast
is logged as an unattributed observation, even when it matches a recent command. It cannot confirm
delivery, update admin attribution or trigger punishment sync. Check server state before retrying
an unconfirmed action. Do not set both options. If neither mode can be verified, mark automated
moderation and warn escalation BLOCKED; do not configure a made-up actor.

### Prepare a test teleport location

Teleport is wired into startup as of #77. With the operator's configured Owner role (the
example grants `*` globally), use `/teleportadd` with the current map name, a name such as
`safe_test`, and **known safe test-map coordinates** supplied by the server operator.
Do not guess coordinates. Optional aliases are separated by `|`. `/teleportlocations`
lists saved locations; `/teleportedit` changes them and `/teleportremove` deletes them.
These management commands operate on the shared per-map location list.

In-game, `!tp` lists locations for the live map and `!tp safe_test` moves the caller.
Only a live game admin may move another player with `!tp <player> safe_test` or move both
players with `!tpwith <player> safe_test`. Use the target's exact PlayFab ID or quote names
containing spaces. See [teleport notes](../src/features/teleport/README.md) for import/index
diagnostics. If startup disables teleport because stored names or aliases collide, resolve
that test-data issue before marking the teleport checks passed.

## 4. Validate, then start

```sh
npm run config:check
```

This reads configuration and checks its shape, required values, RCON passwords and references.
It does **not** log into Discord, connect to MongoDB/RCON, register commands or send messages.
Fix each listed path and repeat until it exits successfully. For example,
`servers[0].rcon.port` means the first server's port. JSON syntax failures do not print file
contents. Success is not a credential, permission, placeholder or connectivity test. You can also run
`npm run smoke` (offline, no secrets or live servers) to verify the full application wiring
against fake RCON, in-memory MongoDB and fake Discord before touching real test servers.

Then, after confirming every retained endpoint/ID belongs to the test setup:

```sh
npm run build
npm start
```

Healthy logs contain `MongoDB connected`, `Registered guild slash commands`,
`Discord client ready`, `Authenticated with RCON server` for each test server, and
`Frezz started`. Logs are structured JSON: read the `msg` field and server/service fields.
RCON connection events can arrive around the startup completion message; confirm them per server.
No repeated authentication/reconnect errors should remain. Logs also go into `logs/`.

If it fails, stop here and fix the reported connection or permission problem. `Frezz started`
alone does not prove all channels or commands work. `npm run dev` is an alternative for source
development, but automatic restarts make the first manual test harder to follow.

## 5. Run the checklist

Use only consenting test players. Record **PASS**, **FAIL** or **BLOCKED**, plus the commit
(`git rev-parse HEAD`). Pick the single test server in every command that offers a server
option. Use Discord's option picker for exact argument names and confirmation prompts.

| Feature | Test and expected result |
| --- | --- |
| Join/leave feed | Join and leave normally: one activity join with history summary, then one leave. A map-change reconnect within two minutes should not produce a false leave/rejoin pair. |
| Wanted feed | On a disposable test player, create three separate short ban records, lifting each ban before rejoining; role limits may require the deliberately configured Owner override and confirmation. Verify `/history`, then rejoin: wanted and activity posts both appear. Without this test history, mark BLOCKED, not PASS. |
| Chat relay | Send an ordinary in-game chat message: it appears in test-chat with the player/server. This tests game-to-Discord delivery. |
| Status embed | Within the update interval, test-status shows the current server/map/player state (plus the country flag if `status.country` is set); it updates after a player joins. |
| `/players` | Operator sees the current players/IDs; a member without the permitted role is denied. |
| `/server` | Shows the selected server's status, map and player count. |
| `/stats` | Shows bot uptime, memory/CPU usage, gateway ping, commit hash and per-server connection status. |
| `/lookupplayer` | Staff-only by default: look up a tester by PlayFab ID, Steam64 or online name and confirm PlayFab profile, rank stats and live admin status appear; a member without permission is denied. |
| `/profile` | Operator views a tester's one-stop profile (identity/link, recent punishments, warns, AutoMod, playtime and alts). |
| Discord `/kick` | With a verified moderation reporting mode configured, kick the consenting non-admin tester: they disconnect, the command reports confirmed success, and a punishment report is recorded. |
| Discord `/ban` | Apply a **one-minute** local test ban: joining is blocked and the report is recorded. Use `/unban` to clean up and confirm rejoining works. Do not enter `0`. |
| Global `/global*` commands | **Needs two servers:** restore the `na_1` object and its `RCON_PASSWORD_NA_1` line (section 3, Configuration file) first. With both test servers configured, apply a **one-minute** `/globalban` (and `/globalmute`) with an unscoped bot-wide role, confirm delivery to eligible servers (skipping `ignoreGlobalPunishments: true`), and clean up with `/globalunban` / `/globalunmute`. Confirm a server-scoped role is denied. |
| Global redelivery queue (#183) | **Needs two servers:** restore the `na_1` object and its `RCON_PASSWORD_NA_1` line (section 3, Configuration file) first. With `globalPunishments.retryQueue.enabled: true` (the default) and `logChannels.punishments` set on both, stop/disconnect the second test server during a short `/globalban`: confirm the online server receives the ban once and the offline server is queued; bring the second server back online and confirm bounded redelivery (no duplicate on server 1) and a resolution notice in that server's punishments channel, then `/globalunban` to clean up. |
| In-game `!timeleft` | Replies with remaining match time or the server's explicit unavailable response; no hang. |
| In-game `!requestadmin test assistance` | Creates an admin-call post with server/player/context, and only configured role mentions. Repeating immediately should hit the cooldown. |
| Warns | `/warn` a fresh test player once: count and warns report appear. Second warning reaches the example kick threshold. Operator uses `/resetwarnings` and confirms cleanup afterward. |
| AutoMod | Operator runs `/automod add word:frezztestword`; non-admin says that word: first-threshold warning and automod report appear. Remove it with `/automod remove word:frezztestword` afterward. Use a fresh tester/history for predictable counts. |
| Admin add/remove | Add the test player through `/addadmin`, confirm live `/admins`, then `/removeadmin` and confirm removal. Approved operations must not trigger an unauthorized-add rollback. |
| AdminGuard alert | Keep rollback off. After the baseline is established, have the test server operator add a consenting test account through a separate game/server console connection; expect an unauthorized-add alert. Remove it through that same console afterward. Do not use bot `/rcon` for this test: bot admin mutations reserve expected changes. |
| Appeals | With `appeals.enabled: true`, real `channel`/`category`, verified `punishmentActor` and a staff role with `appeals` + `unban`: confirm one pinned **Appeal a ban** panel appears on startup. Apply a short local ban to a consenting tester, have them open an appeal via the button/modal and verify private ticket permissions, duplicate-appeal guard, **Deny** + cooldown enforcement, and **Approve** unbanning via RCON/audit, `/history` showing the appeal, and **Close ticket** deleting the channel. For a global ban, approval needs the `globalunban` grant and runs one global unban across every server that takes global punishments: `approved` only when all confirm, otherwise `unknown` naming the servers to check. |
| Announcements | With `announcements.enabled: true` and a short test interval (e.g. `1` minute), keep at least one player online (an empty server gets no scheduled or match-start broadcasts unless `sendWhenEmpty: true`), then confirm scheduled `say` rotation, `onJoin` welcome (with 60 s cooldown) and `onMatchStart`. Test `/announcements` (`list`, `add`, `remove`, `reorder`), restart the bot, and confirm saved messages persist, sequential rotation resumes at the next message instead of message 1, there are no duplicate broadcasts, and it stops cleanly on shutdown. A player rejoining within 60 s of a pre-restart welcome may be welcomed once more. |
| Whitelist kick | Add the allowed test player's PlayFab ID with `/whitelist action:Add PlayFab ID`; enable with online kicks, confirm an ordinary non-admin outsider is kicked while the allowed player stays. Disable afterward and confirm the outsider can join. |
| Map vote | After the initial delay, players use `!votemap` until the configured fraction is reached, then `!votemap <listed map>`; after the timer, the winning supported map loads. Separately test admin `!cancelmapvote`. |
| Teleport | On the map with the prepared safe location, `!tp` lists it and `!tp safe_test` moves the caller there. A live game admin uses `!tpwith <test-player-ID> safe_test`: both consenting testers move. A non-admin cannot move another player. Edit/list/remove the test location through the Discord commands and confirm each change. |
| Killstreaks | With `killstreaks.enabled` and `logChannels.killstreak` configured, a human tester gets five consecutive eligible kills: first blood and configured milestone announcements appear in-game and in test-killstreak. Another tester ends that streak: both destinations show the ended-streak announcement. `!killstreak`, `!topkillstreak` and `/killstreaks` agree. Discord reports must not ping mentions in player names. A Discord failure does not suppress the in-game line. |
| Escalation | On a current short local ban report, Request Escalation opens a request; an eligible Head Admin denies it with a reason. Controls reflect denial and the ban is not extended. Test approvals separately with the reviewed rejection handling in #142; inspect the server and audit after any uncertain result. |
| Shutdown | Press Ctrl+C once: expect `Shutting down`, then `Shutdown complete` and process exit within the ten-second outer deadline. A timeout or failed cleanup is FAIL. Restart and confirm a single set of listeners/posts. |

### Features with separate integration work

Check the [Coordinator board](https://github.com/ablair37/Frezz-RCON-Bot/issues/131) before
running a feature whose PR has not landed. This guide was updated against main `86db5b4`.
Keep BLOCKED results visible rather than treating a config flag as proof the feature is live.

- **Global actions, sync and redelivery:** the global punishment service ([#84](https://github.com/ablair37/Frezz-RCON-Bot/pull/84)),
  `/global*` commands ([#170](https://github.com/ablair37/Frezz-RCON-Bot/pull/170)), the durable
  redelivery queue ([#183](https://github.com/ablair37/Frezz-RCON-Bot/pull/183)) and their startup
  wiring ([#193](https://github.com/ablair37/Frezz-RCON-Bot/pull/193), including
  `syncServerPunishments` and global-ban appeal approvals) are merged. Test them with two servers;
  the example's `syncServerPunishments: false` leaves sync off. AutoMod and warning global ladder
  steps still use their own fan-out, not the shared service, so they do not gain durable retry.
- **Removed settings:** `punishments.save`, `timezone` and `stats.adminActionChannel` were removed in #157 (see `docs/CONFIG-MIGRATION.md`); delete them from older configs.
- **Killstreak Discord reports:** wired into the runtime by [#190](https://github.com/ablair37/Frezz-RCON-Bot/pull/190).
  They need `killstreaks.enabled` on the server and `logChannels.killstreak` set; a disabled server
  or missing channel sends nothing, which is not a failure. With both configured, verify both
  destinations; a missing Discord report is a failure. See [Startup](STARTUP.md).
- **Admin startup recovery:** [#125](https://github.com/ablair37/Frezz-RCON-Bot/issues/125)
  is resolved by [#160](https://github.com/ablair37/Frezz-RCON-Bot/pull/160); admin-activity
  listeners now attach before startup recovery.
- **Stalled shutdown & escalation recovery:** bounded activity-feed shutdown
  ([#134](https://github.com/ablair37/Frezz-RCON-Bot/pull/134)), escalation orphan handling and
  review-grant checks ([#142](https://github.com/ablair37/Frezz-RCON-Bot/pull/142),
  [#165](https://github.com/ablair37/Frezz-RCON-Bot/pull/165),
  [#173](https://github.com/ablair37/Frezz-RCON-Bot/pull/173)) and AdminGuard note cancellation
  ([#175](https://github.com/ablair37/Frezz-RCON-Bot/pull/175)) are merged. With
  [#142](https://github.com/ablair37/Frezz-RCON-Bot/pull/142), the configured owner can still use
  `/escalationresolve list` and `/escalationresolve resolve` (`confirm:RESOLVE` plus an inspection
  note) after inspecting the server ban list and audit. Do not repeatedly approve an uncertain result.
- **Known non-gate follow-ups:** bounding startup appeals housekeeping ([#180](https://github.com/ablair37/Frezz-RCON-Bot/issues/180))
  and temporary permission holds on unconfirmed admin removals ([#181](https://github.com/ablair37/Frezz-RCON-Bot/issues/181))
  are tracked separately; note them as known limits during Test-server run #1 rather than blockers.
- **Automated startup smoke:** `npm run smoke` ([#155](https://github.com/ablair37/Frezz-RCON-Bot/pull/155))
  is merged and runs the mocked/local full-application boot check (see [Startup](STARTUP.md)).

## 6. Report a failure

Open a GitHub issue with: tested commit, feature, expected result, actual result, time and
timezone, whether it repeats, and a short relevant log excerpt including `msg`, error type
and a generic test-server label. Note which setup/checklist step failed and whether other
servers/features still work. For shutdown, include elapsed seconds and the exit code.

Remove tokens, passwords, connection strings, private player IDs, webhook URLs and message
content before posting. Do not attach `.env`, a complete config, database exports or entire
logs. If a command outcome is uncertain, inspect the test server before retrying it.
