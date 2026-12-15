import {
  EmbedBuilder,
  type ChatInputCommandInteraction,
  type InteractionEditReplyOptions,
  type User,
} from 'discord.js';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../config/index.js';
import { createPlayerLinkService } from '../../features/identity/index.js';
import { createInMemoryPlayerLinkStore } from '../../features/identity/fixtures/in-memory-store.js';
import { createLinkCommand, formatDiscordUserHandle } from './link.js';
import type { CommandContext } from './types.js';

const OWNER_ROLE = '100000000000000010';
const MOD_ROLE = '100000000000000011';
const OWNER_USER = '100000000000000001';
const MOD_USER = '100000000000000002';
const TARGET_USER = '100000000000000003';
const PLAYFAB_A = '8DB047B901A3A6D0';
const PLAYFAB_B = '909275ECE8FEDDB';

const config = {
  discord: {
    guildId: '100000000000000000',
    roles: [
      { name: 'Owner', ids: [OWNER_ROLE], commands: ['*'], receiveMentions: true },
      { name: 'Moderator', ids: [MOD_ROLE], commands: ['link'], receiveMentions: false },
    ],
  },
  servers: [{ id: 'eu_1', name: 'EU #1' }],
} as unknown as AppConfig;

const logger = pino({ level: 'silent' });

interface MockOptions {
  subcommand: string;
  user?: { id: string; username: string; discriminator?: string };
  roles?: string[];
  strings?: Record<string, string | null>;
  users?: Record<string, { id: string; username: string; discriminator?: string } | null>;
  booleans?: Record<string, boolean | null>;
  integers?: Record<string, number | null>;
}

function makeContext(opts: MockOptions): {
  ctx: CommandContext;
  replies: (string | InteractionEditReplyOptions)[];
} {
  const replies: (string | InteractionEditReplyOptions)[] = [];
  const caller = opts.user ?? { id: MOD_USER, username: 'mod_user', discriminator: '0' };
  const interaction = {
    user: {
      id: caller.id,
      username: caller.username,
      discriminator: caller.discriminator ?? '0',
    } as User,
    member: { roles: opts.roles ?? [MOD_ROLE] },
    options: {
      getSubcommand: () => opts.subcommand,
      getString: (name: string) => opts.strings?.[name] ?? null,
      getUser: (name: string) => {
        const u = opts.users?.[name];
        if (!u) return null;
        return {
          id: u.id,
          username: u.username,
          discriminator: u.discriminator ?? '0',
        } as User;
      },
      getBoolean: (name: string) => opts.booleans?.[name] ?? null,
      getInteger: (name: string) => opts.integers?.[name] ?? null,
    },
  } as unknown as ChatInputCommandInteraction;

  const ctx: CommandContext = {
    interaction,
    config,
    logger,
    reply: vi.fn((payload: string | InteractionEditReplyOptions) => {
      replies.push(payload);
      return Promise.resolve();
    }),
  };

  return { ctx, replies };
}

describe('/link Discord command', () => {
  it('formats modern and legacy Discord handles cleanly', () => {
    expect(formatDiscordUserHandle({ username: 'chezz', discriminator: '0' })).toBe('chezz');
    expect(formatDiscordUserHandle({ username: 'chezz', discriminator: '1234' })).toBe(
      'chezz#1234',
    );
  });

  it('completes self-service /link verify with an in-game code and rejects replay', async () => {
    const service = createPlayerLinkService({ store: createInMemoryPlayerLinkStore() });
    const command = createLinkCommand({ service });

    const issued = await service.createVerificationCode({
      playFabId: PLAYFAB_A,
      playerName: 'ModGuy',
      serverId: 'eu_1',
    });

    const first = makeContext({
      subcommand: 'verify',
      user: { id: MOD_USER, username: 'mod_guy' },
      roles: [MOD_ROLE],
      strings: { code: issued.code },
    });
    await command.execute(first.ctx);
    expect(first.replies[0]).toEqual(
      expect.stringContaining(`Linked your Discord account <@${MOD_USER}>`),
    );
    expect(first.replies[0]).toEqual(expect.stringContaining(PLAYFAB_A));

    // Reusing the same code responds cleanly with an error reply instead of throwing.
    const replay = makeContext({
      subcommand: 'verify',
      user: { id: MOD_USER, username: 'mod_guy' },
      roles: [MOD_ROLE],
      strings: { code: issued.code },
    });
    await command.execute(replay.ctx);
    expect(replay.replies[0]).toEqual(expect.stringContaining('already been used'));
  });

  it('restricts /link bind and /link list to senior admins/owners and lets owners onboard admins directly', async () => {
    const service = createPlayerLinkService({ store: createInMemoryPlayerLinkStore() });
    const command = createLinkCommand({ service });

    // Regular moderator cannot bind another user or view the full audit list.
    const deniedBind = makeContext({
      subcommand: 'bind',
      user: { id: MOD_USER, username: 'mod_guy' },
      roles: [MOD_ROLE],
      users: { user: { id: TARGET_USER, username: 'new_admin' } },
      strings: { playfab: PLAYFAB_A },
    });
    await command.execute(deniedBind.ctx);
    expect(deniedBind.replies[0]).toEqual(expect.stringContaining('do not have permission'));

    const deniedList = makeContext({
      subcommand: 'list',
      user: { id: MOD_USER, username: 'mod_guy' },
      roles: [MOD_ROLE],
    });
    await command.execute(deniedList.ctx);
    expect(deniedList.replies[0]).toEqual(expect.stringContaining('do not have permission'));

    // Owner binds target admin directly.
    const ownerBind = makeContext({
      subcommand: 'bind',
      user: { id: OWNER_USER, username: 'owner_adam' },
      roles: [OWNER_ROLE],
      users: { user: { id: TARGET_USER, username: 'new_admin' } },
      strings: { playfab: PLAYFAB_A.toLowerCase() },
    });
    await command.execute(ownerBind.ctx);
    expect(ownerBind.replies[0]).toEqual(
      expect.stringContaining(`Bound PlayFab ID \`${PLAYFAB_A}\``),
    );

    // Owner rejects Discord snowflake passed as PlayFab ID via LinkServiceError message.
    const badPlayFab = makeContext({
      subcommand: 'bind',
      user: { id: OWNER_USER, username: 'owner_adam' },
      roles: [OWNER_ROLE],
      users: { user: { id: MOD_USER, username: 'mod_guy' } },
      strings: { playfab: MOD_USER },
    });
    await command.execute(badPlayFab.ctx);
    expect(badPlayFab.replies[0]).toEqual(expect.stringContaining('14-16 character hexadecimal'));

    // Owner audit list shows linked Discord <-> PlayFab identity.
    const auditList = makeContext({
      subcommand: 'list',
      user: { id: OWNER_USER, username: 'owner_adam' },
      roles: [OWNER_ROLE],
    });
    await command.execute(auditList.ctx);
    const listPayload = auditList.replies[0];
    expect(typeof listPayload).toBe('object');
    const firstEmbed =
      typeof listPayload === 'object' && listPayload !== null ? listPayload.embeds?.[0] : undefined;
    expect(firstEmbed).toBeInstanceOf(EmbedBuilder);
    const embedJson = firstEmbed instanceof EmbedBuilder ? firstEmbed.toJSON() : {};
    expect(embedJson.description).toContain(PLAYFAB_A);
    expect(embedJson.description).toContain(`<@${TARGET_USER}>`);
    expect(embedJson.description).toContain('new\\_admin');
  });

  it('supports /link lookup by self, Discord user, PlayFab ID, and cached Discord username, plus /link unlink permissions', async () => {
    const service = createPlayerLinkService({ store: createInMemoryPlayerLinkStore() });
    const command = createLinkCommand({ service });

    await service.bindAdmin({
      playFabId: PLAYFAB_A,
      discordId: MOD_USER,
      discordUsername: 'old_mod_name',
      linkedBy: 'onboarding',
      linkedByDiscordId: OWNER_USER,
    });
    await service.bindAdmin({
      playFabId: PLAYFAB_B,
      discordId: TARGET_USER,
      discordUsername: 'TargetMod',
      linkedBy: 'onboarding',
      linkedByDiscordId: OWNER_USER,
    });

    // Self-lookup refreshes cached username.
    const selfLookup = makeContext({
      subcommand: 'lookup',
      user: { id: MOD_USER, username: 'fresh_mod_name' },
      roles: [MOD_ROLE],
    });
    await command.execute(selfLookup.ctx);
    expect((await service.findByDiscord(MOD_USER))?.discordUsername).toBe('fresh_mod_name');

    // Non-admin cannot look up someone else.
    const deniedLookup = makeContext({
      subcommand: 'lookup',
      user: { id: MOD_USER, username: 'fresh_mod_name' },
      roles: [MOD_ROLE],
      strings: { query: PLAYFAB_B },
    });
    await command.execute(deniedLookup.ctx);
    expect(deniedLookup.replies[0]).toEqual(expect.stringContaining('do not have permission'));

    // Owner looks up by cached Discord username (case-insensitive).
    const usernameLookup = makeContext({
      subcommand: 'lookup',
      user: { id: OWNER_USER, username: 'owner_adam' },
      roles: [OWNER_ROLE],
      strings: { query: '@targetmod' },
    });
    await command.execute(usernameLookup.ctx);
    const lookupPayload = usernameLookup.replies[0];
    const lookupEmbedObj =
      typeof lookupPayload === 'object' && lookupPayload !== null
        ? lookupPayload.embeds?.[0]
        : undefined;
    expect(lookupEmbedObj).toBeInstanceOf(EmbedBuilder);
    const lookupEmbed = lookupEmbedObj instanceof EmbedBuilder ? lookupEmbedObj.toJSON() : {};
    expect(lookupEmbed.description).toContain(PLAYFAB_B);
    expect(lookupEmbed.description).toContain(`<@${TARGET_USER}>`);

    // Non-admin cannot unlink another user.
    const deniedUnlink = makeContext({
      subcommand: 'unlink',
      user: { id: MOD_USER, username: 'fresh_mod_name' },
      roles: [MOD_ROLE],
      users: { user: { id: TARGET_USER, username: 'TargetMod' } },
    });
    await command.execute(deniedUnlink.ctx);
    expect(deniedUnlink.replies[0]).toEqual(expect.stringContaining('only unlink your own'));

    // Non-admin can unlink themselves.
    const selfUnlink = makeContext({
      subcommand: 'unlink',
      user: { id: MOD_USER, username: 'fresh_mod_name' },
      roles: [MOD_ROLE],
    });
    await command.execute(selfUnlink.ctx);
    expect(selfUnlink.replies[0]).toEqual(expect.stringContaining(`Unlinked your Discord account`));
    expect(await service.findByDiscord(MOD_USER)).toBeNull();

    // Owner can unlink another user by PlayFab ID.
    const ownerUnlink = makeContext({
      subcommand: 'unlink',
      user: { id: OWNER_USER, username: 'owner_adam' },
      roles: [OWNER_ROLE],
      strings: { playfab: PLAYFAB_B },
    });
    await command.execute(ownerUnlink.ctx);
    expect(ownerUnlink.replies[0]).toEqual(
      expect.stringContaining(`Unlinked PlayFab ID \`${PLAYFAB_B}\``),
    );
    expect(await service.findByPlayFab(PLAYFAB_B)).toBeNull();
  });
});
