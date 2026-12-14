# Audit: Discord slash commands

Source: `ablair37/RCON-BOT-` `src/commands/discord/` (41 files). File:line references point into that repo.

## How all commands behave
- **Loader:** the command name is the file name. The admin/general/owner folders are organisational only.
- **Permissions:** `config.discord.roles[{name, Ids[], commands[]}]` is checked in each command's `hasPermission()`.
  - It is global: there are no per-server permissions.
  - Discord-native permissions are disabled (commented out), so every command is visible to everyone.
  - **The 10 "general" commands have no permission check and work in DMs.**
- **Selecting a server:** a `server` choice whose options are built from config when commands register, so a restart is needed after config changes.
- **Player resolution:** fuzzy match against the online `playerlist` (Fuse threshold 0.2), then the `cachedPlayers` LRU, then a PlayFab `LookupPlayer`. Names only work for online players.
- **Admin attribution:** the Discord user ID is stored in the PlayFab ID field, and the admin is logged as `"Name#disc (discordID)"`. So admin history and stats never find Discord-issued punishments.
- **The punishment path:** RCON command, then a server-wide `say`, then a `BasePunishment` DB write (**production only**), then a webhook embed.

## Command inventory

Tier key:
- **Role** means the role list in config controls who can run it.
- **Public** means there is no check at all.
- **Owner** means the command is in the default Owner role only.

| Command | Tier | Args | Behavior | Bugs / risks |
|---|---|---|---|---|
| admins | Role | server, pastdays | `adminlist` + `playerlist`, plus playtime from adminActivity.json. Shows a table of last played and total time | The "past N days" sort does nothing (149-152). Unit of total time is unclear. Writes to config during a read |
| ban | Role | server, player, duration (0 = perm), reason? | `ban id dur reason`, say, DB, webhook (and the permanent webhook for perm bans). In sync mode it calls globalBan | A missing reason becomes the literal text `null`. Negative durations accepted. No confirmation on fuzzy matches. Sync mode can shorten an existing ban |
| banned | Role | player | `banlist` on every server | Searches with the raw input, so names never match (84). Dead branch |
| chatlog | Role (default: Mods only) | server, messages ≤ 50 | `chatlog n+1` | 0 is allowed. Unexplained `+1` |
| globalban / globalmute / globalunban / globalunmute | Role | player, (duration, reason) | Confirm button, then loops over servers (skipping disconnected and `ignoreGlobalPunishments`). One GLOBAL log entry; posts to all punishment webhooks | Confirmation is not awaited, so its errors go unhandled. globalmute shows "Duration: 0" rather than PERMANENT |
| history | Role | type (Player/Admin), player | Logs DB, Steam avatar, previous names, total duration, current server, offenses | Admin type misses Discord-issued punishments. Total includes mutes |
| kick | Role | server, player, reason? | Online players only. `kick`, DB, webhook | `null` reason. Logs the server from a stale cache rather than the chosen one (136) |
| kill | Role | server, player | `killplayer`, then "killed by lightning" | Searches all servers but runs on the chosen one, so it silently does nothing if the player is elsewhere. No audit log |
| mute / unmute / unban | Role | server, player, (duration) | RCON, DB, webhook. Sync mode goes global | Wrong server name in logs (cache) |
| rename | Role | server, player, new_name | `renameplayer` | Wrong server (same as kill). Always reports success. No audit |
| say | Role | server, message | `say Name: msg` | No length limit. No audit |
| warn | Role | server, player | Escalation ladder: message, mute, kick, ban, globalmute or globalban. Warns expire; posts to the warns webhook | **The interaction hangs when no threshold matches.** Shows "Duration: NaN". No reason option |
| unwarn | Role | server, player | Confirm, then decrement | Returns a string instead of sending it. Confirmations can race |
| whitelist | Role | on, off, list, add, remove, clear | JSON store; add/remove use a modal of up to 100 IDs | on/off always report success. The clear error path leaves the buttons in place |
| adminactions | **Public** | server, command, pastdays | Chart.js PNG of admin action counts | **Anyone can see admin activity, even in DMs.** Counts ignore the chosen server. The regex also counts UNBAN |
| highestkillstreak | Public | none | In-memory caches | Sends an empty embed if killstreaks are disabled, and the interaction hangs |
| info | Public | none | git hash, versions, server counts | Links to the upstream repo |
| killstreaks | Public | none | Per-server streaks | The players array leaks between servers (19, 30) |
| lookupplayer | Public | player | PlayFab MMR/fight stats, admin status, IDs | No try/catch at all |
| ping | Public | none | Time taken to edit a message | Not real latency |
| players | Public | none | `playerlist` with **PlayFab and Steam IDs** | **Public exposure of player IDs** |
| server | Public | none | `info` + time left on every server | One dead server fails the whole command |
| stats | Public | none | Memory, CPU, uptime | The CPU figure is meaningless (user ÷ system time) |
| teleportlocations | Public | map | Lists locations | Crashes in DMs |
| addadmin / removeadmin | Owner | server, player | Confirm, then cache update, then RCON | Cache updated before the RCON result is checked. No audit |
| globaladdadmin / globalremoveadmin | Owner | player | Loops over servers | The remove confirmation says "give admin" |
| deletehistory | Owner | type, player | Confirm, then `Logs.deleteMany` | **Deletes using the raw typed input. With type=Admin the input becomes a regex, so typing "a" deletes almost all history.** Crashes when duration is undefined |
| deletepunishment | Owner | type, ids, player | Deletes by ObjectId | Raw input. Reports "Deleted" when nothing matched. Mislabels GLOBAL BAN as "Unmuted" |
| rcon | Owner | server, command | **Runs arbitrary RCON** | The output is posted **publicly** (a public defer, then an attempt at ephemeral). No audit webhook |
| resetwarnings | Owner | player | Deletes warns, then posts to every warns webhook | Off by one. Duplicate posts |
| teleportadd / teleportedit / teleportremove | Owner | map, name, x, y, z, aliases | Writes teleportLocations.json | **Edit and remove confirmations can be clicked by anyone.** A `.` in a name corrupts the keys. The edit collision check blocks valid edits. Remove's choices go stale and crash when no maps exist |
| update | Owner | forceupdate? | Triggers the AutoUpdater | Always replies "up to date". **Pulls upstream code over the fork** |

## Cross-cutting problems to fix in Frezz
1. **Permissions:** per-server scoping, Discord-native default permissions, and sensitive "general" commands made admin-only.
2. **Confirmations:** every one must be awaited, check who clicked, and time out cleanly.
3. **Player picker:** use autocomplete plus explicit disambiguation, and a confirmation step for fuzzy-matched targets.
4. **Admin identity:** store the Discord admin as a distinct identity type and link Discord accounts to PlayFab.
5. **Responses:** every RCON response must be checked, and every interaction must get a reply (no hangs).
6. **Audit:** every moderation action goes to a webhook, `say`, `rename`, `kill` and `rcon` included.
7. **Escape user input** going into Discord (markdown and mentions) and into RCON.
8. **DB writes always happen**, whatever `NODE_ENV` is set to.
