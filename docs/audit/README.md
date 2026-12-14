# Schweppes RCON audit

An audit of the bot we run today (`ablair37/RCON-BOT-`, a fork of Tom-Beijner/Mordhau-RCON v1.31.1). It is about 18k lines of TypeScript on eris, slash-create, mongoose and the PlayFab SDK. Only `src/` was audited; the duplicate `.ts` files at the repo root are flattened copies.

| Doc | Covers |
|---|---|
| [01-discord-commands.md](01-discord-commands.md) | All 41 slash commands: permissions, behavior, bugs |
| [02-rcon-layer-and-ingame-commands.md](02-rcon-layer-and-ingame-commands.md) | RCON client, event parsing, 16 in-game chat commands |
| [03-core-systems-data-config.md](03-core-systems-data-config.md) | AutoMod, warns, killstreaks, map vote, teleport, whitelist, stats, status embeds, punishment pipeline, data model, config, security |

## Fix on the live bot now
1. **Change every secret.** A `config.json` with live secrets is still in `RCON-BOT-` git history (commit `fa49dc4` only deleted it). That means the Discord token, RCON passwords, Mongo credentials and Steam key.
2. **Turn off the AutoUpdater** (`autoUpdate.enabled: false`). It overwrites our fork with upstream code whenever the versions differ.
3. **Don't use `/deletehistory` with type=Admin.** The input becomes a regex, so a short string can wipe most of the punishment history.
4. **`/players`, `/adminactions` and `/lookupplayer` are public.** Anyone in the guild, or in DMs, can see player IDs and admin activity.

## Most important bugs (behavior you may have noticed)
- **Match-state handling stops after the first match** of each bot run. Killstreaks never reset, map vote is never re-armed, and change-map hooks never run (02 · A.7).
- **The RCON timeout is effectively infinite** and commands run one at a time. One lost reply freezes that server's bot connection until restart (02 · A.1-2).
- **PlayFab lookup failures are cached as empty players**, which leads to crashes on join and "undefined" in chat logs (02 · A.11).
- **No unhandled-rejection guard.** Any async error can kill the process.
- **`/warn` hangs** when the warn count doesn't hit a threshold. Warn and AutoMod show "Duration: NaN".
- **Long punishment histories are silently dropped** from report embeds.
- **The admin-chat channel is a no-op**, so every "admin chat" notice is lost.
- **Punishments are only written to the DB when `NODE_ENV=production`.**
- **Discord-issued punishments store the Discord ID as the PlayFab ID**, so admin history and stats miss them.

## Feature parity checklist (Frezz must do all of these, working)

**RCON / server**
- [ ] Multi-server RCON with reconnect and a server-down alert (role pings after N minutes)
- [ ] `listen` to chat, login, punishment, matchstate and killfeed after every auth
- [ ] Chat relay to Discord (Admin/Player tagged)
- [ ] Join/leave activity feed with ban history; "wanted" feed for repeat offenders (3+ bans)
- [ ] Unauthorized-admin detection (punishments from non-admins, adminlist diffs) with alerts and optional rollback
- [ ] Live status embed per server (players, map, mode, connect link, flag)

**Moderation**
- [ ] Ban, kick, mute, unban, unmute, kill, rename, say, from Discord and in-game
- [ ] Global ban, mute, unban, unmute; `syncServerPunishments` mode; per-server `ignoreGlobalPunishments`
- [ ] Punishment logs in the DB; report embeds to the punishments and permanent-bans webhooks
- [ ] History lookup by player or by admin; delete history or a single punishment
- [ ] Warn system with an escalation ladder, expiry and infinite scaling; unwarn; reset
- [ ] AutoMod profanity filter on chat and names, with an escalation ladder
- [ ] Whitelist per server (on/off/add/remove/list/clear)
- [ ] Add/remove admin, per server and globally; admin list with playtime tracking
- [ ] Admin-action stats with charts
- [ ] Raw `/rcon` for owners
- [ ] `/banned`, `/chatlog`, `/players`, `/server`, `/lookupplayer` (MMR/stats), `/info`, `/ping`, `/stats`

**Gameplay**
- [ ] Killstreaks: announcements, first blood, streak ended, top streak, `/killstreaks`
- [ ] Map vote (rock-the-vote style) with threshold, cooldown, initial delay, cancel
- [ ] Teleport locations per map with aliases; `tp`, `tpwith`; owner CRUD
- [ ] `timeleft`, `requestadmin` (to the adminCalls webhook)

**Config**
- [ ] Discord role → command permissions; mention roles
- [ ] Every per-server feature flag in 03 · C

Dropped on purpose: AutoUpdater, the legacy JSON migration script, the unused `failedpunishments` collection, and the stub lag-report parser.
