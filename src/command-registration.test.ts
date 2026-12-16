import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { commands } from './discord/commands/index.js';
import { CommandRegistry } from './discord/commands/registry.js';
import { KillstreakTracker } from './features/killstreaks/index.js';
import { registerDefaultInGameCommands } from './ingame/commands/defaults.js';
import type { InGameCommandDefinition } from './ingame/router.js';

// This maps exported factories to their public commands, not a second command registry.
// Discovery below makes a newly added factory fail until it is wired and represented here.
const discordFactories: Record<string, string[]> = {
  createEscalationDeliveryCommand: ['escalationdelivery'],
  createTeleportCommands: ['teleportlocations', 'teleportadd', 'teleportedit', 'teleportremove'],
  createTeleportLocationsCommand: ['teleportlocations'],
  createTeleportAddCommand: ['teleportadd'],
  createTeleportEditCommand: ['teleportedit'],
  createTeleportRemoveCommand: ['teleportremove'],
  createAnnouncementsCommand: ['announcements'],
  createAutoModCommand: ['automod'],
  createEscalationResolveCommand: ['escalationresolve'],
  createAdminActionsCommand: ['adminactions'],
  createBanCommand: ['ban'],
  createKickCommand: ['kick'],
  createKillCommand: ['kill'],
  createMuteCommand: ['mute'],
  createRenameCommand: ['rename'],
  createSayCommand: ['say'],
  createUnbanCommand: ['unban'],
  createUnmuteCommand: ['unmute'],
  createGlobalBanCommand: ['globalban'],
  createGlobalMuteCommand: ['globalmute'],
  createGlobalUnbanCommand: ['globalunban'],
  createGlobalUnmuteCommand: ['globalunmute'],
  createWarnCommands: ['warn', 'unwarn', 'resetwarnings'],
  createAddAdminCommand: ['addadmin'],
  createAdminsCommand: ['admins'],
  createRemoveAdminCommand: ['removeadmin'],
  createGlobalAddAdminCommand: ['globaladdadmin'],
  createGlobalRemoveAdminCommand: ['globalremoveadmin'],
  createLinkCommand: ['link'],
  createProfileCommand: ['profile'],
  createKillstreaksCommand: ['killstreaks'],
  createWhitelistCommand: ['whitelist'],
  createWhitelistCommands: ['whitelist'],
  createRconCommand: ['rcon'],
  createHistoryCommands: ['history', 'deletehistory', 'deletepunishment', 'banned'],
  createPlayersCommand: ['players'],
  createLookupPlayerCommand: ['lookupplayer'],
  createServerCommand: ['server'],
  createChatlogCommand: ['chatlog'],
  createInfoCommand: ['info'],
  createPingCommand: ['ping'],
  createStatsCommand: ['stats'],
};
const ingameFactories: Record<string, string[]> = {
  createTeleportInGameCommands: ['tp', 'tpwith'],
  createTpCommand: ['tp'],
  createTpWithCommand: ['tpwith'],
  createInGameWarnCommands: ['warn', 'unwarn'],
  registerInGameWarnCommands: ['warn', 'unwarn'],
  createInGameModerationCommands: ['ban', 'kick', 'mute', 'unban', 'unmute', 'kill'],
  registerInGameModerationCommands: ['ban', 'kick', 'mute', 'unban', 'unmute', 'kill'],
  registerMapVoteCommands: ['votemap', 'cancelmapvote'],
  createTimeleftCommand: ['timeleft'],
  createRequestAdminCommand: ['requestadmin'],
  createInGameLinkCommand: ['link'],
  registerKillstreakCommands: ['killstreak', 'topkillstreak'],
  registerUtilityCommands: ['timeleft', 'requestadmin'],
  registerDefaultInGameCommands: [
    'tp',
    'tpwith',
    'votemap',
    'cancelmapvote',
    'warn',
    'unwarn',
    'timeleft',
    'requestadmin',
    'link',
    'killstreak',
    'topkillstreak',
    'ban',
    'kick',
    'mute',
    'unban',
    'unmute',
    'kill',
  ],
};

const internalRegistrars = {
  targetedBuilder:
    'Builds slash-command options for the registered moderation factories; not a command handler.',
  globalBuilder:
    'Builds slash-command options for the registered global moderation factories; not a command handler.',
  registerGuildCommands:
    'Discord REST publisher consumes an existing registry; it does not define commands.',
};

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory()
      ? sources(path)
      : path.endsWith('.ts') && !/\.(?:test|d)\.ts$/.test(path)
        ? [path]
        : [];
  });
}

/** Exported factory declarations (including arrow functions) are discovered across all src areas. */
function discoverFactories(): string[] {
  const names: string[] = [];
  for (const path of sources(join(process.cwd(), 'src'))) {
    const source = ts.createSourceFile(
      path,
      readFileSync(path, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    for (const statement of source.statements) {
      if (
        !ts.canHaveModifiers(statement) ||
        !ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
      )
        continue;
      const functions = ts.isFunctionDeclaration(statement)
        ? [statement]
        : ts.isVariableStatement(statement)
          ? statement.declarationList.declarations.flatMap((d) =>
              d.initializer &&
              (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))
                ? [{ name: d.name, type: d.initializer.type }]
                : [],
            )
          : [];
      for (const fn of functions) {
        const name = fn.name?.getText(source);
        if (!name) continue;
        if (
          /^register.*Commands$/.test(name) ||
          /(?:SlashCommand|InGameCommandDefinition)/.test(fn.type?.getText(source) ?? '')
        )
          names.push(name);
        // Also catch inferred return types wherever feature command factories are implemented.
        else if (/^create.*Commands?$/.test(name)) names.push(name);
      }
    }
  }
  return names.sort();
}

describe('application command coverage', () => {
  it('accounts for every exported command factory and registrar in the source tree', () => {
    expect(discoverFactories()).toEqual(
      [
        ...Object.keys(discordFactories),
        ...Object.keys(ingameFactories),
        ...Object.keys(internalRegistrars),
      ].sort(),
    );
  });
  it('includes every Discord factory output in the real default registry', () => {
    const registry = new CommandRegistry(commands);
    for (const [factory, names] of Object.entries(discordFactories)) {
      for (const name of names)
        expect(registry.get(name), `${factory} must register /${name}`).toBeDefined();
    }
  });
  it('includes every in-game factory output and rejects collisions in the default entry point', () => {
    const registered = new Map<string, InGameCommandDefinition>();
    registerDefaultInGameCommands(
      {
        register: (command) => {
          for (const name of [command.name, ...(command.aliases ?? [])]) {
            expect(registered.has(name), `duplicate ${name}`).toBe(false);
            registered.set(name, command);
          }
        },
      },
      {
        manager: {
          send: () => Promise.resolve('OK'),
          getOnlinePlayers: () => [],
          getServerState: () => ({ connected: true }),
          isLiveAdmin: () => false,
        },
        killstreaks: new KillstreakTracker({ servers: [] }),
        requestAdmin: { config: { servers: [] }, resolveWebhookUrl: () => Promise.resolve(null) },
        moderation: {
          config: { servers: [] },
          getEchoAdmin: () => ({ source: 'unknown', name: 'RCON' }),
          punishments: {
            recordPunishment: () => Promise.reject(new Error('registration must not audit')),
            registerExpectedEcho: () => () => {},
          },
        },
      },
    );
    for (const [factory, names] of Object.entries(ingameFactories)) {
      for (const name of names)
        expect(registered.get(name), `${factory} must register !${name}`).toBeDefined();
    }
  });
});
