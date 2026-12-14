# Audit: RCON layer & in-game commands

Source: `ablair37/RCON-BOT-` (Schweppes / Tom-Beijner Mordhau-RCON v1.31.1 fork).
Scope: `src/rcon/*`, `src/structures/Rcon.ts`, `RCONCommandContext.ts`, `BaseRCONCommands.ts`, `src/commands/rcon/**`.
File:line references point into that repo. Items marked *unverified* need confirming against a live Mordhau server.

## A. RCON client and connection layer

### Low-level client (`src/rcon/`)
- **Protocol** (`packet.ts`): Source RCON framing: int32 LE length, then id and type, then the payload and two NUL bytes. Auth is type 3 and Command is type 2. The `PacketType` enum also declares `Broadcast = 54325`, but nothing uses it. **Packet type is never checked**: decode ignores it.
- **Framing** (`splitter.ts`): a Transform stream that keeps a buffer and emits whole frames by their length prefix.
- **Queue** (`queue.ts`): a PromiseQueue with `maxPending` (default 1), so only one command is in flight at a time. It is paused on socket close and resumed after auth.
- **Request/response matching** (`rcon.ts:190-207`): after auth, a packet is matched to a request by `packet.id`. Before auth, every incoming packet is assumed to answer `requestId-1`. **Any packet without a waiting callback is emitted as a `broadcast` string**, with NULs and `\n` stripped. This is the only way events are detected.
- **Events emitted:** `connect`, `authenticated`, `broadcast`, `end`, `error`.
- **Timeout:** a per-packet timer. Default 2000 ms, but the bot overrides it (see below).
- **Not in the library:** keepalive and reconnect. Both live in `structures/Rcon.ts`.

### Bot connection (`structures/Rcon.ts`, one instance per configured server)
- **`initialize()`** (1583): creates the client with **`timeout: 999999999`** (about 11.5 days) and wires up the events.
- **On `authenticated`** (1601):
  - Sends `listenstatus`. Any of `chat, matchstate, killfeed, login, punishment` that are missing are subscribed with `listen <event>`. This runs on every reconnect.
  - Then `getServerInfo()` (the `info` command; sets hostname, gamemode and map) and `updateCache()` (`playerlist`, a PlayFab lookup per player, and `adminlist`).
- **On `end`** (1684, plus a duplicate handler at 1648):
  - Clears the connection flags and logs the disconnect.
  - If `serverDownNotification` is configured, starts a countdown. When it finishes, the bot posts a "Server X is down" embed that pings roles with `receiveMentions`.
  - Calls `reconnect()`.
- **`reconnect()`** (1560): retries every 2.5 s, with no backoff.
- **Keepalive** (2098): every 30 s it sends `alive`. A reply of "Not connected" triggers reconnect. A success also runs `saveAdmins()`.

### Broadcast events and what the bot does

| Prefix | Action |
|---|---|
| `Login: … logged in` | **onJoin**, in order: PlayFab lookup and cache; whitelist check; AutoMod name check (kick if profane, post to `automod` webhook); admin activity tracking; join post to `activity` with ban history; 3+ bans means "naughty", posted to `wanted` |
| `Login: … logged out` | **onLeave**: adds up admin activity time, clears the player's killstreak and vote, posts to `activity` (and to `wanted` for naughty players) |
| `Punishment: Admin …` | **onPunishment**: if the admin isn't in the cached `adminlist`, it is treated as an unauthorized admin: re-sync, alert, revert. Otherwise the action is logged to the DB, or propagated globally when `syncServerPunishments` is on. Vote kicks and server-full kicks are ignored |
| `Chat: ID, Name, (Channel) msg` | Every line goes to the `chat` webhook. Then the AutoMod anti-slur check. Then in-game command dispatch for messages starting with `ingamePrefix` (default `-`) |
| `MatchState: …` | Waiting to start / In progress (`onMatchStart`: refresh cache, open map vote, reset killstreaks, announcements) / Leaving map. Each is posted to `activity` |
| `Killfeed: … killed …` / `committed suicide` | Updates the killstreak tracker |

**Admin-list guard** (`saveAdmins`, 459): every 30 s it diffs `adminlist` against the cached set. Adds and removes are reported with role pings. Optional rollback (`adminListSaving.rollbackAdmins`).

### Bugs and risks: connection layer
1. **The timeout is effectively disabled** (`Rcon.ts:1588`) and the queue runs one command at a time. One lost response blocks every later command on that server forever, including the keepalive, so half-open connections are never detected. There is no TCP keepalive either.
2. **Auth can hang forever.** If the server never answers auth, `reconnecting` stays true and the bot never recovers (1572-1577).
3. **Multi-packet responses are not handled** (`rcon.ts:190-206`). The extra packets show up as fake "broadcasts", so `playerlist`, `banlist` and `mutelist` may be truncated (*unverified* for Mordhau).
4. **Pre-auth id mapping.** A wrong password may be treated as success (*unverified*).
5. **Commands queued while disconnected are replayed after reconnect.** Stale bans, kicks and says can run late.
6. **`sendRaw` returns the string "Not connected" instead of throwing.** Callers treat it as a server reply.
7. **MatchState handling breaks after the first match** (1957-1965): `data` still has its `"MatchState: "` prefix, so the state checks never match. Killstreaks are never reset, map vote is never re-armed, and `onMatchChangeMap` never runs.
8. **Chat parse loses text.** It drops everything after a second `": "`, turns commas into spaces, and breaks on names containing `", "` or `)`. The chat channel (All/Team) is thrown away.
9. **Punishment parse is fragile.** A null match throws. The greedy `(.*)player` picks the wrong ID if a name or reason contains "player". The kick reason filter probably misses.
10. **Switch fallthrough** (1357-1381): reverting an unauthorized ban also runs unmute. Punishments issued by the bot itself may be double-logged or treated as "unauthorized" (*unverified*).
11. **PlayFab failure poisons the cache** with `{server}`-only entries that are never refreshed, which crashes later at `player.ids.playFabID` (1054).
12. **Unhandled promise rejections** in onJoin, onLeave, onPunishment and command execute. There is no `unhandledRejection` handler, and on Node 15+ that kills the process.
13. **Discord latency blocks commands.** The chat webhook is awaited before AutoMod and command dispatch (1875).
14. `process.env.NODE_ENV.trim()` throws if `NODE_ENV` is unset.
15. **Admin-chat messages are never sent.** `say(msg, "adminchat")` is a no-op (409).
16. **`getServerInfo` is positional** and `currentMap` goes stale (item 7), so teleport locations use the wrong map.
17. **Splitter:** off-by-one loop, no length sanity check (a corrupt length grows the buffer without bound), and timed-out callbacks are never deleted.
18. `listenstatus` substring check is not verified, and the debug log is inverted.
19. **With rollback on, `saveAdmins` never updates its cache.** It logs "Investigate this!" every 30 s.
20. **Admin activity:** server names with dots break the config path, and a session across midnight is recorded as 0.
21. Typo "none give" (276).

## B. In-game commands

How dispatch works:
- Prefix is `ingamePrefix`. Command name is the filename plus aliases.
- `adminsOnly` is checked against the cached `adminlist`.
- A command must be enabled in the server's `rcon.ingameCommands`; teleport and map vote have their own flags.
- Options are parsed with dashdash.
- **All replies use the server-wide `say`.**

| Command | Who | Syntax | Behavior | Bugs |
|---|---|---|---|---|
| ban | Admin | `ban <name/id> -d <min> [-r reason]` | Fuzzy-matches an online player, or does a PlayFab lookup so offline players can be banned; then logs it | No permanent (0) duration. A multi-word `-r` reason corrupts the player lookup. Fuzzy match can hit the wrong player |
| kick | Admin | `kick <name/id> [-r reason]` | Online players only | Same reason bug. Calls `LookupPlayer(undefined)` when no match |
| kill | Admin | `kill <name/id>` | `killplayer`, "killed by lightning" | No audit log |
| mute | Admin | `mute <name/id> -d <min>` | Mute and log | No permanent mute |
| unmute | Admin | `unmute <name/id>` | Unmute and log | none |
| unban | Admin | `unban <id>` | PlayFab lookup, then unban and log | A failed lookup sends `unban undefined` |
| warn | Admin | `warn <name/id>` | Escalating thresholds (message, mute, kick, ban, globalmute, globalban). Warn expiry and an option for infinite scaling | No reason argument. No feedback if no threshold matches. Shows "Duration: NaN" |
| unwarn | Admin | `unwarn <name/id>` | Decrements the warn count | Its messages are never shown |
| tpwith | Admin | `tpwith <player> <loc \| x y z>` | Teleports the caller and the target | Case bug in location lookup. Coordinate mode is broken. Location names can't have spaces |
| cancelmapvote | Admin | | Stops the vote timer | Does not clear votes |
| tp | Everyone (others need admin) | `tp [player] <loc \| x y z>` | Teleport | Same case and space bugs. Integer coordinates only. Stale map |
| killstreak | Everyone | `killstreak [player]` | Current streak | Silent on not-found |
| topkillstreak | Everyone | | Match's top streak | Never reset (A.7) |
| timeleft | Everyone | | `getmatchduration` | A parse failure shows "less than a minute" |
| votemap | Everyone | `votemap [n]` | Threshold to start, then a timed vote, then `changelevel` | Inconsistent threshold units. Not re-armed (A.7) |
| requestadmin (+aliases) | Everyone | `requestadmin [msg]` | Posts to the `adminCalls` webhook | No cooldown (spam). No role ping |

## C. Requirements carried into Frezz
- **Real timeouts.** A few seconds per command. On timeout, drop and reconnect. Add TCP keepalive, exponential backoff and an auth timeout.
- **Correlation by id and type**, plus the multi-packet terminator technique for list commands.
- **On disconnect, reject queued commands.** Never replay them.
- **Re-`listen` after every auth.** Consider `scorefeed`.
- **Mordhau line formats.** Build a fixtures test suite for Login, Chat, Punishment, MatchState, Killfeed, `playerlist`, `info` and `getmatchduration`. Parse from fixed anchors (ID positions), because names can contain `( ) , :`, "player", "killed" and a leading `-`.
- **Players keyed by PlayFab ID.** Cache with a TTL and never cache failures.
- **Avoid feedback loops.** Decide whether bot-issued punishments echo back on `punishment`.
- **Keep the admin-list guard:** detection, rollback and pings.
- **Throttle `say`.** Every reply is server-wide.
- **A proper argument parser:** quoted reasons, permanent durations, multi-word names, and fuzzy-match disambiguation.
- **Per-server isolation.** One queue per server, bounded fan-out, failures contained.
