import { z } from 'zod';
import { sanitizeRconFreeText } from '../rcon/text.js';
import { snowflake } from './env.js';

/*
 * Schema for config.json: every non-secret setting, global and per server.
 * Objects are strict, so a typo in a key name is an error instead of being silently ignored.
 * Sections with defaults can be left out of config.json entirely.
 */

const positiveInt = z.number().int().positive();

const playfabId = z
  .string()
  .regex(/^[A-Fa-f0-9]{14,16}$/, 'must be a 14-16 character hexadecimal PlayFab ID');

const perTargetWindowSchema = z.strictObject({
  /** Max bans per target player within `windowHours`; null/omitted = no ban count limit. */
  maxBans: positiveInt.nullable().optional(),
  /** Max mutes per target player within `windowHours`; null/omitted = no mute count limit. */
  maxMutes: positiveInt.nullable().optional(),
  windowHours: positiveInt.default(168),
});

const perTargetWindowOverrideSchema = z.strictObject({
  maxBans: positiveInt.nullable().optional(),
  maxMutes: positiveInt.nullable().optional(),
  windowHours: positiveInt.optional(),
});

const perAdminWindowSchema = z.strictObject({
  /** Max ban/mute actions a single admin may take within `windowMinutes`. */
  maxActions: positiveInt.default(5),
  windowMinutes: positiveInt.default(10),
  /** Automatically block further ban/mute actions when the admin trips the rate limit. */
  autoLockout: z.boolean().default(true),
  /** Post an alert when tripped (targets server `logChannels.audit`, falling back to `overrides` then `punishments`). */
  alertOnTrip: z.boolean().default(true),
});

const perAdminWindowOverrideSchema = z.strictObject({
  maxActions: positiveInt.optional(),
  windowMinutes: positiveInt.optional(),
  autoLockout: z.boolean().optional(),
  alertOnTrip: z.boolean().optional(),
});

const banLimitOverrideEntry = z
  .strictObject({
    /** Role name matching an entry in `discord.roles[]`. */
    role: z.string().min(1).optional(),
    /** Explicit Discord user ID granted this override. */
    discordUserId: snowflake.optional(),
    /** Explicit PlayFab ID for in-game/console admins. */
    playfabId: playfabId.optional(),
    /** Server IDs this override applies to; omit for every server. */
    servers: z.array(z.string().min(1)).min(1).optional(),
    /** Full bypass shorthand (true = bypass all ban limits). */
    bypassBanLimits: z.boolean().default(false),
    durationCap: z.boolean().default(false),
    permanent: z.boolean().default(false),
    perTargetWindow: z.boolean().default(false),
    perAdminWindow: z.boolean().default(false),
  })
  .superRefine((entry, ctx) => {
    if (!entry.role && !entry.discordUserId && !entry.playfabId) {
      ctx.addIssue({
        code: 'custom',
        message: 'must specify at least one of role, discordUserId, or playfabId',
      });
    }
    if (
      !entry.bypassBanLimits &&
      !entry.durationCap &&
      !entry.permanent &&
      !entry.perTargetWindow &&
      !entry.perAdminWindow
    ) {
      ctx.addIssue({
        code: 'custom',
        message:
          'must enable bypassBanLimits or at least one granular flag (durationCap, permanent, perTargetWindow, perAdminWindow)',
      });
    }
  });

function validateDurationCaps(
  caps: readonly number[] | undefined,
  maxCap: number | null | undefined,
  field: 'banDurationCapsMinutes' | 'muteDurationCapsMinutes',
  maxField: 'maxBanDurationMinutes' | 'maxMuteDurationMinutes',
  ctx: z.RefinementCtx,
): void {
  if (!caps) return;
  for (let i = 0; i < caps.length; i++) {
    const step = caps[i]!;
    if (i > 0 && step < caps[i - 1]!) {
      ctx.addIssue({
        code: 'custom',
        path: [field, i],
        message: `must be greater than or equal to previous step (${caps[i - 1]})`,
      });
    }
    if (maxCap !== undefined && maxCap !== null && step > maxCap) {
      ctx.addIssue({
        code: 'custom',
        path: [field, i],
        message: `cannot exceed ${maxField} (${maxCap})`,
      });
    }
  }
}

/**
 * Ban-limit barriers and overrides for human admin actions (Discord and in-game/console).
 * Automated `warns` and `automod` escalation ladders are bot policy and do not go through `banLimits`.
 */
const banLimitsSchema = z
  .strictObject({
    enabled: z.boolean().default(false),
    /** Flat max ban duration in minutes (positive integer); null/omitted = unlimited. Permanent bans (0) are controlled by `allowPermanent`. */
    maxBanDurationMinutes: positiveInt.nullable().optional(),
    /** Flat max mute duration in minutes (positive integer); null/omitted = unlimited. Permanent mutes (0) are controlled by `allowPermanent`. */
    maxMuteDurationMinutes: positiveInt.nullable().optional(),
    /** Optional non-decreasing max ban durations in minutes by offense number (1st, 2nd, 3rd, ...). */
    banDurationCapsMinutes: z.array(positiveInt).min(1).optional(),
    /** Optional non-decreasing max mute durations in minutes by offense number (1st, 2nd, 3rd, ...). */
    muteDurationCapsMinutes: z.array(positiveInt).min(1).optional(),
    /** Whether permanent (0-minute) bans and mutes are allowed without an override. */
    allowPermanent: z.boolean().default(false),
    perTargetWindow: perTargetWindowSchema.prefault({}),
    perAdminWindow: perAdminWindowSchema.prefault({}),
    /** Single canonical list of role, Discord user, and PlayFab admin overrides. */
    overrides: z.array(banLimitOverrideEntry).default([]),
  })
  .superRefine((limits, ctx) => {
    validateDurationCaps(
      limits.banDurationCapsMinutes,
      limits.maxBanDurationMinutes,
      'banDurationCapsMinutes',
      'maxBanDurationMinutes',
      ctx,
    );
    validateDurationCaps(
      limits.muteDurationCapsMinutes,
      limits.maxMuteDurationMinutes,
      'muteDurationCapsMinutes',
      'maxMuteDurationMinutes',
      ctx,
    );
  })
  .prefault({});

const serverBanLimitsSchema = z
  .strictObject({
    enabled: z.boolean().optional(),
    maxBanDurationMinutes: positiveInt.nullable().optional(),
    maxMuteDurationMinutes: positiveInt.nullable().optional(),
    banDurationCapsMinutes: z.array(positiveInt).min(1).optional(),
    muteDurationCapsMinutes: z.array(positiveInt).min(1).optional(),
    allowPermanent: z.boolean().optional(),
    perTargetWindow: perTargetWindowOverrideSchema.optional(),
    perAdminWindow: perAdminWindowOverrideSchema.optional(),
  })
  .superRefine((limits, ctx) => {
    validateDurationCaps(
      limits.banDurationCapsMinutes,
      limits.maxBanDurationMinutes,
      'banDurationCapsMinutes',
      'maxBanDurationMinutes',
      ctx,
    );
    validateDurationCaps(
      limits.muteDurationCapsMinutes,
      limits.maxMuteDurationMinutes,
      'muteDurationCapsMinutes',
      'maxMuteDurationMinutes',
      ctx,
    );
  });

const globalPunishmentsSchema = z
  .strictObject({
    /**
     * Overall per-server timeout budget (ms) for a global punishment operation (which may send
     * multiple RCON commands, e.g. lift temp ban + apply new ban). Individual RCON commands still
     * honour `servers[].rcon.commandTimeoutMs`.
     */
    perServerTimeoutMs: positiveInt.default(5000),
    /** Max servers targeted concurrently during global fan-out. */
    maxConcurrency: positiveInt.default(5),
    retryQueue: z
      .strictObject({
        enabled: z.boolean().default(true),
        maxAttempts: positiveInt.default(5),
        backoffMs: positiveInt.default(60_000),
        ttlHours: positiveInt.default(24),
      })
      .prefault({}),
  })
  .prefault({});

/** Escalation step for AutoMod and warns: what happens when a player reaches `at` infractions. */
const thresholdStep = z
  .strictObject({
    at: positiveInt,
    action: z.enum(['message', 'mute', 'kick', 'ban', 'globalmute', 'globalban']),
    /** Minutes; 0 means permanent. Required for mutes and bans, not allowed otherwise. */
    durationMinutes: z.number().int().nonnegative().optional(),
    /** Optional text shown to the player. */
    message: z.string().min(1).optional(),
  })
  .superRefine((step, ctx) => {
    const timed = !['message', 'kick'].includes(step.action);
    if (timed && step.durationMinutes === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['durationMinutes'],
        message: `is required for "${step.action}" (0 = permanent)`,
      });
    }
    if (!timed && step.durationMinutes !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['durationMinutes'],
        message: `is not allowed for "${step.action}"`,
      });
    }
  });

const thresholdLadder = z
  .array(thresholdStep)
  .superRefine((steps, ctx) => {
    const seen = new Set<number>();
    steps.forEach((step, index) => {
      if (seen.has(step.at)) {
        ctx.addIssue({
          code: 'custom',
          path: [index, 'at'],
          message: `duplicate threshold ${step.at}`,
        });
      }
      seen.add(step.at);
    });
  })
  .transform((steps) => [...steps].sort((a, b) => a.at - b.at));

const role = z.strictObject({
  name: z.string().min(1),
  ids: z.array(snowflake).min(1),
  /** Command names this role may use; "*" for all. */
  commands: z.array(z.string().min(1)).default([]),
  receiveMentions: z.boolean().default(false),
  /** Server ids this role applies to; omit for every server. */
  servers: z.array(z.string()).optional(),
});

const nonNegativeInt = z.number().int().nonnegative();

export const MAX_ANNOUNCEMENT_LENGTH = 200;
/** One day maximum; stays well below Node's 32-bit `setTimeout` limit (35,791 min). */
export const MAX_ANNOUNCEMENT_INTERVAL_MINUTES = 1440;
export const MAX_ANNOUNCEMENT_MESSAGES = 50;

const announcementTextSchema = z.string().superRefine((value, ctx) => {
  const cleaned = sanitizeRconFreeText(value, MAX_ANNOUNCEMENT_LENGTH + 1);
  if (cleaned.length === 0) {
    ctx.addIssue({
      code: 'custom',
      message: 'must contain at least one non-delimiter RCON character',
    });
    return;
  }
  if (Array.from(cleaned).length > MAX_ANNOUNCEMENT_LENGTH) {
    ctx.addIssue({
      code: 'custom',
      message: `cannot exceed ${MAX_ANNOUNCEMENT_LENGTH} characters after RCON sanitization`,
    });
  }
});

const serverAnnouncementsSchema = z.strictObject({
  enabled: z.boolean().default(false),
  intervalMinutes: positiveInt.max(MAX_ANNOUNCEMENT_INTERVAL_MINUTES).default(15),
  order: z.enum(['sequential', 'random']).default('sequential'),
  messages: z.array(announcementTextSchema).max(MAX_ANNOUNCEMENT_MESSAGES).default([]),
  /** Optional welcome message (`{player}` substitutes up to 32 chars; rendered line is capped to 200 chars at send time). */
  onJoin: announcementTextSchema.optional(),
  onMatchStart: announcementTextSchema.optional(),
  sendWhenEmpty: z.boolean().default(false),
});

const adminGuardServerSchema = z.strictObject({
  /** Explicit role IDs to ping; omit to use `discord.roles[].receiveMentions`. */
  pingRoles: z.array(snowflake).default([]),
  /** Suppress duplicate non-admin punishment alerts within this window (ms). */
  punishmentDebounceMs: nonNegativeInt.default(5000),
  /** Grace window after a server connects before flagging non-admin punishments (ms). */
  punishmentGraceMs: nonNegativeInt.default(2000),
  /** Trusted actor/console IDs only (case-insensitive), never display names. */
  ignoredPunishmentAdmins: z.array(z.string().min(1)).default(['RCON']),
  /** Minimum interval between rollback attempts per server (ms). */
  rollbackCooldownMs: nonNegativeInt.default(5000),
});

const serverSchema = z.strictObject({
  /** Stable id: lowercase letters, digits and underscores. Also names the RCON password env var. */
  id: z.string().regex(/^[a-z0-9_]+$/, 'must be lowercase letters, digits or underscores'),
  name: z.string().min(1),
  rcon: z
    .strictObject({
      host: z.string().min(1),
      port: z.number().int().min(1).max(65535),
      commandTimeoutMs: positiveInt.default(5000),
      /** Opt in only after verifying actorless observations and explicit command acknowledgments. */
      actorlessPunishments: z.literal(true).optional(),
      /** Verified actor from this server's bot-issued punishment broadcasts. */
      punishmentActor: z
        .strictObject({
          name: z.string().trim().min(1).max(100),
          playFabId: z
            .string()
            .regex(/^[0-9a-fA-F]{14,16}$/)
            .optional(),
          discordId: snowflake.optional(),
        })
        .optional(),
    })
    .refine((rcon) => !(rcon.actorlessPunishments && rcon.punishmentActor), {
      message: 'Use either actorlessPunishments or a verified punishmentActor, not both',
      path: ['actorlessPunishments'],
    }),

  ignoreGlobalPunishments: z.boolean().default(false),
  adminListSaving: z.boolean().default(false),
  /** Optional tuning for the admin-list guard; absent means defaults in `src/features/adminguard/`. */
  adminGuard: adminGuardServerSchema.optional(),
  saveAdminActivity: z.boolean().default(true),
  teleportSystem: z.boolean().default(false),
  automod: z.boolean().default(false),
  whitelist: z
    .strictObject({
      /** Enforced by default until a per-server stored whitelist state overrides it. */
      enabled: z.boolean().default(false),
      /** When enabling via Discord/helpers, also kick non-whitelisted players already online. */
      kickOnlineOnEnable: z.boolean().default(true),
    })
    .prefault({}),
  killstreaks: z
    .strictObject({
      enabled: z.boolean().default(false),
      countBotKills: z.boolean().default(false),
    })
    .prefault({}),

  status: z
    .strictObject({
      channel: snowflake.optional(),
      updateIntervalSeconds: positiveInt.default(60),
      showPlayerList: z.boolean().default(true),
      hideIpPort: z.boolean().default(false),
      /**
       * Optional ISO 3166-1 alpha-2 country code (e.g. "US") shown as a flag in the status embed.
       * Semantically validated by the status feature: an invalid code shows no flag and logs a
       * configuration warning instead of failing startup.
       */
      country: z.string().optional(),
    })
    .prefault({}),

  mapVote: z
    .strictObject({
      enabled: z.boolean().default(false),
      voteDurationSeconds: positiveInt.default(60),
      cooldownSeconds: positiveInt.default(600),
      initialDelaySeconds: z.number().int().nonnegative().default(120),
      /** Fraction of online players needed to start a vote, 0-1. */
      threshold: z.number().gt(0).max(1).default(0.5),
      maps: z.array(z.string().min(1)).default([]),
    })
    .prefault({})
    .refine((vote) => !vote.enabled || vote.maps.length > 0, {
      message: 'maps must list at least one map when the vote is enabled',
      path: ['maps'],
    }),

  /** Optional scheduled announcements / rotating MOTD; absent means disabled defaults in `src/features/announcements/`. */
  announcements: serverAnnouncementsSchema.optional(),

  serverDown: z
    .strictObject({
      afterMinutes: positiveInt.default(5),
      channel: snowflake.optional(),
      pingRoles: z.array(snowflake).default([]),
    })
    .prefault({}),

  /**
   * Alerts (in `serverDown.channel`, pinging `serverDown.pingRoles`) when the server browser
   * lists this server with fewer mods than expected, i.e. it booted without its mods (#212).
   */
  modWatch: z
    .strictObject({
      enabled: z.boolean().default(false),
      /** Game (not RCON) public IPv4 address, as the server browser lists it. */
      gameHost: z.ipv4().optional(),
      /** Game (not RCON) port. */
      gamePort: z.number().int().min(1).max(65535).optional(),
      /** Alert when the listing shows fewer mods than this. */
      expectedMods: positiveInt.optional(),
    })
    .refine((watch) => !watch.enabled || watch.gameHost !== undefined, {
      message: 'gameHost is required when the mod watch is enabled',
      path: ['gameHost'],
    })
    .refine((watch) => !watch.enabled || watch.gamePort !== undefined, {
      message: 'gamePort is required when the mod watch is enabled',
      path: ['gamePort'],
    })
    .refine((watch) => !watch.enabled || watch.expectedMods !== undefined, {
      message: 'expectedMods is required when the mod watch is enabled',
      path: ['expectedMods'],
    })
    .optional(),

  logChannels: z
    .strictObject({
      chat: snowflake.optional(),
      punishments: snowflake.optional(),
      activity: snowflake.optional(),
      wanted: snowflake.optional(),
      permanent: snowflake.optional(),
      automod: snowflake.optional(),
      killstreak: snowflake.optional(),
      adminCalls: snowflake.optional(),
      warns: snowflake.optional(),
      audit: snowflake.optional(),
      overrides: snowflake.optional(),
      escalation: snowflake.optional(),
    })
    .prefault({}),

  /** Optional per-server overrides for global `banLimits`. */
  banLimits: serverBanLimitsSchema.optional(),

  /** In-game commands enabled on this server; empty means none. */
  ingameCommands: z.array(z.string().min(1)).default([]),
});

export const configSchema = z
  .strictObject({
    discord: z.strictObject({
      guildId: snowflake,
      /** Discord user ID allowed to run owner-only commands such as `/rcon` (fail closed if unset). */
      ownerId: snowflake.optional(),
      roles: z.array(role).default([]),
    }),
    ingamePrefix: z.string().min(1).max(3).default('!'),
    syncServerPunishments: z.boolean().default(false),
    adminListSaving: z.strictObject({ rollbackAdmins: z.boolean().default(false) }).prefault({}),
    killstreaks: z
      .strictObject({
        /** Kill count -> message, e.g. { "5": "{player} is on a 5 kill streak!" }. */
        messages: z.record(z.string().regex(/^\d+$/, 'keys must be kill counts'), z.string()),
      })
      .prefault({ messages: {} }),
    automod: z
      .strictObject({
        adminsBypass: z.boolean().default(true),
        infiniteDurationScaling: z.boolean().default(false),
        /** Infractions older than this stop counting. */
        infractionDecayDays: positiveInt.default(30),
        thresholds: thresholdLadder.default([]),
      })
      .prefault({}),
    warns: z
      .strictObject({
        infiniteDurationScaling: z.boolean().default(false),
        resetAfterDays: positiveInt.default(30),
        thresholds: thresholdLadder.default([]),
      })
      .prefault({}),
    banLimits: banLimitsSchema,
    globalPunishments: globalPunishmentsSchema,
    /** Ban appeals (#146): a panel message in `channel`, one private ticket channel per appeal. */
    appeals: z
      .strictObject({
        enabled: z.boolean().default(false),
        /** Text channel holding the pinned "Appeal a ban" message. */
        channel: snowflake.optional(),
        /** Category the private ticket channels are created in. */
        category: snowflake.optional(),
        /** Hours a denied ban must wait before it can be appealed again. */
        cooldownHours: z.number().int().nonnegative().max(8760).default(72),
      })
      .prefault({})
      .refine((appeals) => !appeals.enabled || (appeals.channel && appeals.category), {
        message: 'channel and category are required when appeals are enabled',
        path: ['channel'],
      }),
    servers: z.array(serverSchema).min(1, 'must list at least one server'),
  })
  .superRefine((config, ctx) => {
    const ids = new Set<string>();
    const names = new Set<string>();
    config.servers.forEach((server, index) => {
      if (ids.has(server.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['servers', index, 'id'],
          message: `duplicate id "${server.id}"`,
        });
      }
      if (names.has(server.name)) {
        ctx.addIssue({
          code: 'custom',
          path: ['servers', index, 'name'],
          message: `duplicate name "${server.name}"`,
        });
      }
      ids.add(server.id);
      names.add(server.name);
      if (server.modWatch?.enabled && !server.serverDown.channel) {
        ctx.addIssue({
          code: 'custom',
          path: ['servers', index, 'serverDown', 'channel'],
          message: 'is required when the mod watch is enabled (its alerts are posted there)',
        });
      }
    });
    const roleNames = new Set<string>();
    config.discord.roles.forEach((r, roleIndex) => {
      if (roleNames.has(r.name)) {
        ctx.addIssue({
          code: 'custom',
          path: ['discord', 'roles', roleIndex, 'name'],
          message: `duplicate role name "${r.name}"`,
        });
      }
      roleNames.add(r.name);
      r.servers?.forEach((id, i) => {
        if (!ids.has(id)) {
          ctx.addIssue({
            code: 'custom',
            path: ['discord', 'roles', roleIndex, 'servers', i],
            message: `unknown server id "${id}"`,
          });
        }
      });
    });
    config.banLimits.overrides.forEach((override, overrideIndex) => {
      if (override.role !== undefined && !roleNames.has(override.role)) {
        ctx.addIssue({
          code: 'custom',
          path: ['banLimits', 'overrides', overrideIndex, 'role'],
          message: `unknown role name "${override.role}"`,
        });
      }
      override.servers?.forEach((id, i) => {
        if (!ids.has(id)) {
          ctx.addIssue({
            code: 'custom',
            path: ['banLimits', 'overrides', overrideIndex, 'servers', i],
            message: `unknown server id "${id}"`,
          });
        }
      });
    });
  });

export type FileConfig = z.infer<typeof configSchema>;
export type ServerFileConfig = FileConfig['servers'][number];
export type ThresholdStep = z.infer<typeof thresholdStep>;
export type BanLimitsConfig = FileConfig['banLimits'];
export type ServerBanLimitsConfig = NonNullable<ServerFileConfig['banLimits']>;
export type ServerAnnouncementsConfig = NonNullable<ServerFileConfig['announcements']>;
export type BanLimitOverrideConfig = BanLimitsConfig['overrides'][number];
export type GlobalPunishmentsConfig = FileConfig['globalPunishments'];
