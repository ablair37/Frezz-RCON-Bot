# Frezz RCON Bot: build plan (draft)

The goal is full feature parity with the Schweppes bot (see `docs/audit/README.md` checklist), every feature working, plus our own additions.

## Proposed stack
| Area | Choice | Why |
|---|---|---|
| Runtime | Node 22 LTS + TypeScript (strict) | Same language as the old bot, so features port directly |
| Discord | discord.js v14 | Maintained, native slash commands, autocomplete, modals and buttons. Replaces eris 0.15 + slash-create 5 |
| RCON | Our own small client, with tests | Proper id/type correlation, real timeouts, multi-packet handling, backoff, no replaying of queued commands |
| Database | MongoDB (mongoose 9) | Keeps the existing Atlas punishment history importable as-is. All JSON state files (whitelist, teleports, activity, stats) move into collections, with indexes |
| Config | `.env` for secrets + a validated `config.json` (zod) for everything else | Secrets never in git |
| Tests | vitest + fixtures of real Mordhau broadcast lines | Parsers are where the old bot breaks |
| Ops | pm2 or Docker; structured logs; crash guards | |

These are recommendations. Chezz and Adam pick.

## Decisions
- **2026-12-14 Database:** MongoDB Atlas **free tier (M0)** on Adam's own Atlas account (org "Adam's Org", Project 0). This is for now.
  - The existing `FredsLoggerCluster` is paused; resume it or create a new cluster when Frezz first connects.
  - The old bot's `fredrcon` cluster belongs to someone else's account. Importing its history needs that owner's help, and its password must be changed because it is in leaked git history.
- **2026-12-14 mongoose 9, not 8** (Adam): every mongoose 8 release bundles a MongoDB driver with critical advisories (GHSA-qmhq-mh7j-xr7c, GHSA-77w5-j825-v4qm); mongoose 9.13.5 is patched. Logger is pino (+ pino-roll for rotation). Prettier formats code; its check runs in `npm run lint`.

## Layout
```
src/
  rcon/        client.ts, packet.ts, parser.ts (+ fixtures/tests)
  servers/     ServerManager, per-server state (players, admins, match)
  features/    moderation/, warns/, automod/, killstreaks/, mapvote/, teleport/, whitelist/, status/, adminwatch/, stats/
  discord/     commands/, components/, embeds/, permissions.ts
  ingame/      command router + commands
  db/          models + repositories
  config/      schema + loader
```

## Milestones
1. **Foundation:** config/env, logger, crash guards, Mongo, the RCON client with tests, the event parser with fixtures, multi-server manager with reconnect and the down alert.
2. **Visibility:** chat relay, join/leave feed, status embeds, `/players`, `/server`, `/chatlog`.
3. **Moderation core:** ban/kick/mute/unban/unmute/kill/rename/say (Discord and in-game), punishment logs and reports, history, global and sync punishments, the admin-list guard.
4. **Warns and AutoMod.**
5. **Gameplay:** killstreaks, map vote, teleport, timeleft, requestadmin.
6. **Admin tooling:** whitelist, add/remove admin, admin activity and stats charts, delete history/punishment, `/rcon`.
7. **Import old data** from the existing Mongo DB and JSON files.
8. **Frezz extras:** see below.

## Ideas for "more things" (to discuss)
- Link Discord accounts to PlayFab IDs, so admins are attributed correctly and players can self-link.
- Appeals flow: a ticket channel and buttons to approve or deny an unban.
- Player profile command: all punishments, warns, AutoMod hits, playtime and alt detection by shared IDs.
- Scheduled server messages and rotating MOTD.
- A web dashboard (read-only to start).
- Cooldowns and rate limits on public in-game commands.
- Per-server permissions (moderator on server A but not B).

<!-- Fill in Fred's Fights-specific wants here. -->
