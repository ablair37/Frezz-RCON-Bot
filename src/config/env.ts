import { z } from 'zod';

/** A Discord ID (user, role, channel, guild, application). */
export const snowflake = z
  .string({ error: 'is missing' })
  .regex(/^\d{17,20}$/, 'must be a Discord ID (17-20 digits)');

const PLACEHOLDER_PREFIX = 'replace_with_';

/** A required secret that must not still be the `.env.example` placeholder. */
const secret = z
  .string({ error: 'is missing' })
  .trim()
  .min(1, 'is empty')
  .refine(
    (value) => !value.startsWith(PLACEHOLDER_PREFIX),
    'is still the .env.example placeholder',
  );

/**
 * Secrets and deploy settings. These come only from the environment (or `.env`), never from
 * config.json. Per-server RCON passwords are read separately: see `rconPasswordEnvName`.
 */
export const envSchema = z.object({
  DISCORD_TOKEN: secret,
  DISCORD_APP_ID: snowflake,
  MONGODB_URI: secret.refine(
    (value) => value.startsWith('mongodb://') || value.startsWith('mongodb+srv://'),
    'must start with mongodb:// or mongodb+srv://',
  ),
  PLAYFAB_CUSTOM_ID: secret,
  /** Optional: only Steam avatar/profile lookups need it. */
  STEAM_API_KEY: secret.optional(),
  /** Optional: Discord user ID allowed to run owner-only commands such as `/rcon`. */
  OWNER_DISCORD_ID: snowflake.optional(),
  /** Path to the non-secret config file. */
  CONFIG_PATH: z.string().trim().min(1).default('config.json'),
});

export type Env = z.infer<typeof envSchema>;

/** The env var holding a server's RCON password, e.g. server id `eu_1` -> `RCON_PASSWORD_EU_1`. */
export function rconPasswordEnvName(serverId: string): string {
  return `RCON_PASSWORD_${serverId.toUpperCase()}`;
}

export const rconPasswordSchema = secret;
