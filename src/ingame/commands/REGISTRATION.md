# Application command registration

The Discord `commands` export includes `/killstreaks` and `/whitelist`. Before login/dispatch, composition supplies the running services with `setDefaultKillstreaksSource(tracker)` and `setDefaultWhitelistService(whitelist)`. These hooks resolve at execution time, so registration does not create a second tracker or whitelist service. Clear both hooks with `undefined` during shutdown. Missing services produce a reply without mutations.

Register in-game commands once per router, before attaching chat events:

```ts
registerDefaultInGameCommands(router, {
  manager,
  killstreaks: tracker,
  requestAdmin: { config, resolveWebhookUrl },
  moderation: { punishments, config, getEchoAdmin, checkLimits },
  link: { service: playerLinks, sendPrivate },
});
```

This installs `timeleft`, `requestadmin` (and its aliases), `killstreak`, `topkillstreak`, `link`, `warn`, `unwarn`, and the moderation commands `ban`, `kick`, `mute`, `unban`, `unmute`, `kill`. The router still enforces server command allow-lists, live admin authorization, and throttling. The shared tracker, punishment service, full server manager, and canonical link service must be the same instances used elsewhere in the application. Pass the real ban-limit adapter and bot echo identity through the moderation options; see `MODERATION.md`. Startup construction and teardown are in `src/bootstrap.ts`.

`sendPrivate(serverId, playFabId, message)` must deliver only to the verified calling player. The original bot's `RCONCommandContext.say` is server-wide and is **not** a suitable implementation. No private Mordhau command is assumed here. Without a verified private transport, `link` remains registered but replies that private delivery is unavailable and never issues a verification code. An administrator can use Discord `/link bind` instead. Private transport failures never echo a code into public chat.

`src/command-registration.test.ts` discovers exported command factories and registrars across `src`, including arrow functions and feature folders. Each must map to commands in the actual default registries, or have a documented internal-only exception. `registerGuildCommands` publishes an already-built registry; `targetedBuilder` builds moderation command options rather than a handler. When adding a feature factory, register it and update that coverage map in the same PR. Its in-game adapter must be called from `registerDefaultInGameCommands`, not only from tests.

Warning commands are registered as `/warn`, `/unwarn`, `/resetwarnings`, `!warn`, and `!unwarn`. Composition installs the shared warning service and player source using `setDefaultWarnCommandOptions({ service, players })` from `features/warns`, and clears it with `undefined` during shutdown. In-game registration also accepts an explicit `warns` option. Without a configured service, commands reply that warning management is unavailable and perform no mutations. The production bootstrap constructs this shared service and installs and clears these hooks during application startup and shutdown.

Map-vote, teleport, and global-punishment factories in pending PRs #75/#77/#84 are not copied into this branch. Their authors must add default registration and coverage when integrating those features.

Reference: original `ablair37/RCON-BOT-` `src/structures/RCONCommandContext.ts`, Discord `general/killstreaks.ts`, RCON `general/timeleft.ts`, and the Discord/RCON command audits. Public utility behavior and restricted whitelist management are preserved; unavailable services reply instead of hanging.
