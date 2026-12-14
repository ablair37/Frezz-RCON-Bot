# Audit: core systems, data model, config, security

Source: `ablair37/RCON-BOT-` `src/` (everything except commands and the RCON layer). File:line references point into that repo.

## A. Systems

### Startup (`index.ts`, `Watchdog.ts`)
- **Startup order:**
  1. Load the config.
  2. Run the AutoUpdater.
  3. Connect to Mongo.
  4. Create the LRU caches (`cachedPlayers`, `naughtyPlayers`, `punishedPlayers`).
  5. Log in to PlayFab.
  6. Start slash-create on top of the Eris gateway.
  7. One `Rcon` per server, then AutoMod, Whitelist and the in-game commands.
  8. Status intervals.
- **On ready and on guild join/leave**, the bot:
  - re-syncs all slash commands;
  - auto-creates a webhook per log channel;
  - refreshes the status embeds.
- **No express server**, although express is a dependency.
- Bugs:
  - **No error handling in `launch()`** and no `unhandledRejection`/`uncaughtException` handlers.
  - Wrong variables are logged (1428, 1632).
  - Webhooks are fetched N times.

### Server status embeds
- **What it shows:** per server, online/offline, a `steam://connect` link, country flag (ipinfo.io), mode, map and players (chunked). The data comes from RCON `info`/`playerlist` plus PlayFab `GetCurrentGames`, fuzzy-matched by name.
- **Recovery:** after 5 edit errors it re-posts. On startup it deletes every bot message in the channel.
- Bugs:
  - A `return` inside the server loop skips every later server when one has no channel (Watchdog.ts:191).
  - The error counter is shared across servers.
  - Fuzzy PlayFab matching can show the wrong server.
  - `updateInverval` typo in the defaults (Config.ts:401).

### AutoMod (profanity)
- **What it does:**
  - retext-profanities checks chat against `bannedWords.json`; the same check runs on usernames at join.
  - Hits are counted in the Mongo `infractions` collection.
  - Escalation: message, mute, kick, ban, globalmute or globalban, chosen by threshold matched with fractional parts. Durations scale when infinite scaling is on.
  - Posts to the `automod` webhook as the fake admin "AutoMod (1337)".
- Bugs:
  - "Duration: NaN" for message and kick actions.
  - **Infractions never decay** with infinite scaling, which is the default.
  - Fractional threshold matching is fragile.
  - `server` may be undefined.

### Warns
- Mongo `warns` collection with a TTL expiry (`resetAfterDuration`, default about 1 month). Uses the same threshold ladder as AutoMod.

### KillStreak
- An in-memory map per server. Messages at configured kill counts, "first blood", and "ended X's streak" at 5 or more.
- **Messages are only sent when `NODE_ENV=production`.**
- Bug: crashes on a null winner or loser when `countBotKills` is on.

### MapVote
- Rock-the-vote style: requests until `ceil(threshold × players)` is reached, a timed vote, then `changelevel`. Has a cooldown, an initial delay and admin cancel.
- Bugs:
  - Vote count compared to a ratio (31).
  - Cancel does not clear the votes.
  - Untracked timers can re-enable voting mid-match.
  - 0 players means a vote starts instantly.
  - Never re-armed because of the MatchState bug (see 02).

### Teleport
- `teleportLocations.json`: map → name → `{aliases, x, y, z}`. A `.` in a name corrupts the dot-path keys.

### Whitelist
- `whitelist.json`, keyed by server **name**: renaming a server drops its whitelist.
- Checked on join only, so enabling it does not kick players already online. Admins bypass it.

### Admin activity tracking
- **Data:** `adminActivity.json` (**2.3 MB**, rewritten synchronously on every write) holds per-admin, per-server, per-day sessions.
- Bugs:
  - Sessions that cross midnight lose their time.
  - Admins online across a restart get no session.

### Admin action stats and charts
- **How it collects:** watches Mordhau's own "Admin Action" webhook embeds in a channel, parses them, and counts into `stats.json`. Each message costs an RCON round trip to every server. Charts are rendered with chart.js.
- Bugs:
  - A null admin crashes it.
  - Embed text is used unsanitised in dot-path keys.
  - Probably needs the privileged Message Content intent (*unverified*).
  - The lag-report branch is a stub.

### Punishment pipeline (`BasePunishment`, `handlers/*`)
- **Flow:** resolve the player, log the action, cache the punishment, load history, fetch the Steam avatar, post a "REPORT" embed to the punishments webhook (plus the permanent webhook for permanent bans), then write to Mongo `logs` (**production only**).
- Bugs:
  - **Histories over 1024 characters are silently dropped** from embeds.
  - **The Steam API key is sent over plain HTTP** (181).
  - Crashes on a null lookup.
  - Dead regex code.

### Global punishments
- **What they do:** `globalBan/Mute/Unban/Unmute/AddAdmin/RemoveAdmin` loop over servers **sequentially**, skipping ones that ignore global punishments or are disconnected.
- **Ban and mute flow:** lift any temporary punishment, refuse if it is permanent, run the RCON command, check for "processed successfully", announce in-game, then log once.
- Bugs:
  - `duration.toNumber()` crashes on an optional mute duration (906).
  - The admin cache is mutated before RCON and never rolled back.
  - The lifted temporary punishment is not restored if the new one fails.
  - One hung server stalls the whole loop.

### Logging
- winston console output plus daily-rotated files (14 days).
- Discord webhooks: chat, punishments, activity, wanted, permanent, automod, killstreak, adminCalls, warns.
- No rate-limit or retry handling; promises are not awaited.

### AutoUpdater (remove)
- **What it does:** compares the local version with **upstream Tom-Beijner master**. On *any* difference it downloads the repo, copies it over the app root, runs `npm install` and restarts pm2.
- Risks:
  - Silently reverts fork customisations.
  - A network error is treated as "update needed".
  - Each update adds another interval.
  - **Supply-chain RCE risk.**

### Migration
- One-off importer of legacy JSON punishments. Writes are not awaited before `process.exit`, so data can be lost.

### PlayFab
- Title `12D56`, `LoginWithCustomID` with a global session.
- `LookupPlayer`: SteamID → PlayFabId → profile. Batch lookups go 25 at a time.
- `MordhauAPI` logs in on every call.
- No caching beyond the LRU. **Failures get cached as empty players** (see 02).

## B. Data model

| Store | Fields | Purpose |
|---|---|---|
| Mongo `logs` | ids[{platform,id}], id, player, server, type, date, admin "name (id)", reason, duration | Punishment history |
| Mongo `infractions` | id, infractions, words[][] | AutoMod |
| Mongo `warns` | id, infractions, expirationDate (TTL) | Warns |
| Mongo `failedpunishments` | | **Unused** |
| config.json | see C | Main config, including secrets |
| bannedWords.json | words[] | Profanity list |
| teleportLocations.json | maps.map.locations.name{aliases, coordinates} | Teleports |
| whitelist.json | servers[{name,enabled}], players[{id,server}] | Whitelist |
| adminActivity.json | admins.id.servers.srv.activity.date{start,end,duration} | Admin playtime |
| stats.json | admins.id.servers.srv.adminActions.date.command: n | Admin action counts |
| In memory | player caches, killstreaks, votes, status message IDs, admin sets, webhooks | Lost on restart |

- **There are no Mongo indexes** besides the TTL one, so every history lookup is a collection scan.
- `adminActivity.json` and `stats.json` are committed to git and contain player IDs and names.

## C. Config surface (`example.config.json`)

**Global settings**
- `ingamePrefix`, `consoleTimezone`, `syncServerPunishments`
- `autoUpdate.{enabled,checkInterval}`
- `bot.{token,publicKey,id}`
- `adminListSaving.rollbackAdmins`
- `killstreakMessages.<n>`
- `automod.{infiniteDurationScaling,adminsBypass,infractionThresholds}`
- `warns.{infiniteDurationScaling,resetAfterDuration,infractionThresholds}`
- `discord.roles[{name,Ids,commands,receiveMentions}]`
- `mordhau.accountId`, `steam.key`, `database.{host,database,username,password}`

**Per server** (`servers[]`)
- `name`
- `rcon.{host,port,password}`
- Feature flags: `adminListSaving`, `ignoreGlobalPunishments`, `teleportSystem`, `killstreaks.{enabled,countBotKills}`, `automod`, `saveAdminActivity`
- `punishments.{shouldSave,types.*}`
- `status.{updateInterval,channel,showPlayerList,hideIPPort,fallbackValues}`
- `mapVote.{enabled,voteDuration,voteCooldown,voteThreshold,initialDelay,maps[]}`
- `stats.{adminActionWebhookChannel,serverLagReportsWebhookChannel}`
- `serverDownNotification.{timer,channel}`
- `logChannels.{chat,punishments,activity,wanted,permanent,automod,killstreak,adminCalls,warns}`
- `ingameCommands[]`

## D. Security and ops
1. **Secrets in git history.** Commit `fa49dc4` deleted a `config.json` with live secrets, which are still recoverable from history. **Change the Discord token, RCON passwords, Mongo credentials and Steam key**, then purge the history or delete the repo. Frezz must load secrets from env/`.env` and git-ignore them from day one.
2. **AutoUpdater.** Disable it on the live bot now (`autoUpdate.enabled: false`). Do not port it.
3. **Injection:**
   - Unescaped `$regex` in Mongo history and delete queries (Database.ts:70, 133).
   - Dot-path key injection in the JSON stores.
   - Raw reasons and names in RCON strings.
   - Markdown and mention injection in Discord replies.
4. **Dependencies:** eris 0.15, slash-create 5, mongoose 5 (EOL), Node 16 (EOL), TypeScript 4.3. Unused: express, dashdash usage aside, crud-object-diff, deep-cleaner.
5. **Single points of failure:**
   - One process with no crash guards.
   - Sequential fan-out across servers.
   - Whole-file JSON rewrites.
   - Most state is in memory.
   - Nothing is persisted outside production.
