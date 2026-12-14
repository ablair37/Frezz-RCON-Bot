import { z } from 'zod';
import { snowflake } from './env.js';

/*
 * Schema for config.json: every non-secret setting, global and per server.
 * Objects are strict, so a typo in a key name is an error instead of being silently ignored.
 * Sections with defaults can be left out of config.json entirely.
 */

const positiveInt = z.number().int().positive();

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

const timezone = z.string().refine((tz) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}, 'must be an IANA time zone such as "UTC" or "America/New_York"');

const serverSchema = z.strictObject({
  /** Stable id: lowercase letters, digits and underscores. Also names the RCON password env var. */
  id: z.string().regex(/^[a-z0-9_]+$/, 'must be lowercase letters, digits or underscores'),
  name: z.string().min(1),
  rcon: z.strictObject({
    host: z.string().min(1),
    port: z.number().int().min(1).max(65535),
    commandTimeoutMs: positiveInt.default(5000),
  }),

  ignoreGlobalPunishments: z.boolean().default(false),
  adminListSaving: z.boolean().default(false),
  saveAdminActivity: z.boolean().default(true),
  teleportSystem: z.boolean().default(false),
  automod: z.boolean().default(false),
  punishments: z.strictObject({ save: z.boolean().default(true) }).prefault({}),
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

  serverDown: z
    .strictObject({
      afterMinutes: positiveInt.default(5),
      channel: snowflake.optional(),
      pingRoles: z.array(snowflake).default([]),
    })
    .prefault({}),

  stats: z.strictObject({ adminActionChannel: snowflake.optional() }).prefault({}),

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
    })
    .prefault({}),

  /** In-game commands enabled on this server; empty means none. */
  ingameCommands: z.array(z.string().min(1)).default([]),
});

export const configSchema = z
  .strictObject({
    discord: z.strictObject({
      guildId: snowflake,
      roles: z.array(role).default([]),
    }),
    timezone: timezone.default('UTC'),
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
    });
    config.discord.roles.forEach((r, roleIndex) => {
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
  });

export type FileConfig = z.infer<typeof configSchema>;
export type ServerFileConfig = FileConfig['servers'][number];
export type ThresholdStep = z.infer<typeof thresholdStep>;
