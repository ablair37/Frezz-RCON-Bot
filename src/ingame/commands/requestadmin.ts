import type { Logger } from 'pino';
import { escapeDiscordText, sanitizeChatText } from '../../features/chatlog/format.js';
import type { InGameCommandContext, InGameCommandDefinition } from '../router.js';

export interface AdminCallServer {
  id: string;
  name: string;
  logChannels?: { adminCalls?: string };
}

export interface RequestAdminConfig {
  servers: readonly AdminCallServer[];
  discord?: {
    roles?: readonly {
      ids: readonly string[];
      receiveMentions: boolean;
      servers?: readonly string[];
    }[];
  };
}

export interface RequestAdminOptions {
  config: RequestAdminConfig;
  /** Resolve logChannels.adminCalls to a Discord webhook. Failures are never cached here. */
  resolveWebhookUrl: (server: AdminCallServer, signal: AbortSignal) => Promise<string | null>;
  fetch?: typeof globalThis.fetch;
  logger?: Logger;
  now?: () => number;
  /** Server-wide cooldown after successful delivery, shared by all players/aliases. Default: 60s. */
  cooldownMs?: number;
  /** Total budget for resolving and delivering one notification. Default: 5s. */
  requestTimeoutMs?: number;
}

export interface AdminCallPayload {
  content: string;
  allowed_mentions: { parse: []; roles: string[]; users: []; replied_user: false };
  embeds: {
    title: string;
    fields: { name: string; value: string }[];
  }[];
}

function safeField(value: string, limit: number): string {
  const chars = Array.from(sanitizeChatText(value));
  return (
    escapeDiscordText(
      chars.length > limit ? `${chars.slice(0, limit - 1).join('')}…` : chars.join(''),
    ) || 'Not provided'
  );
}

function buildPayload(
  context: InGameCommandContext,
  server: AdminCallServer,
  config: RequestAdminConfig,
): AdminCallPayload {
  const roles = [
    ...new Set(
      (config.discord?.roles ?? [])
        .filter(
          (role) =>
            role.receiveMentions &&
            (role.servers === undefined || role.servers.includes(server.id)),
        )
        .flatMap((role) => role.ids)
        .filter((id) => /^\d{17,20}$/.test(id)),
    ),
  ].slice(0, 50); // Keep content below Discord's 2000-character limit, even with 20-digit IDs.
  return {
    content: roles.map((id) => `<@&${id}>`).join(' '),
    allowed_mentions: { parse: [], roles, users: [], replied_user: false },
    embeds: [
      {
        title: 'Admin assistance requested',
        fields: [
          { name: 'Server', value: `${safeField(server.name, 80)} (${safeField(server.id, 40)})` },
          { name: 'Player', value: safeField(context.playerName, 64) },
          { name: 'PlayFab ID', value: safeField(context.playFabId, 32) },
          // Keep every token, including dash-prefixed text; this command has no flags.
          { name: 'Message', value: safeField(context.args.join(' '), 400) },
        ],
      },
    ],
  };
}

function webhookUrl(value: string | null): URL {
  if (!value) throw new Error('Missing admin-call webhook');
  const url = new URL(value);
  if (
    url.protocol !== 'https:' ||
    !['discord.com', 'discordapp.com', 'canary.discord.com', 'ptb.discord.com'].includes(
      url.hostname,
    ) ||
    !/^\/api(?:\/v\d+)?\/webhooks\/\d{17,20}\/[^/]+$/.test(url.pathname) ||
    url.username ||
    url.password ||
    url.port
  ) {
    throw new Error('Invalid Discord webhook');
  }
  url.searchParams.set('wait', 'true');
  return url;
}

/** Includes resolver time; an uncooperative resolver/transport cannot hold the server lock forever. */
async function withDeadline(
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<void>,
): Promise<void> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('Admin-call delivery timed out'));
    }, timeoutMs);
  });
  try {
    await Promise.race([run(controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export function createRequestAdminCommand(options: RequestAdminOptions): InGameCommandDefinition {
  const cooldownMs = options.cooldownMs ?? 60_000;
  const timeoutMs = options.requestTimeoutMs ?? 5000;
  for (const [name, value] of [
    ['cooldownMs', cooldownMs],
    ['requestTimeoutMs', timeoutMs],
  ] as const) {
    if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) {
      throw new RangeError(`${name} must be a positive timer-safe integer`);
    }
  }
  const servers = new Map(options.config.servers.map((server) => [server.id, server]));
  const nextAllowed = new Map<string, number>();
  const pending = new Set<string>();
  const now = options.now ?? Date.now;
  const fetch = options.fetch ?? globalThis.fetch;

  return {
    name: 'requestadmin',
    aliases: ['requestadmins', 'reqadmins', 'reqadmin', 'admincall'],
    // Also bound retries during an outage; successful notifications have the longer cooldown below.
    throttle: { refillIntervalMs: 5000 },
    async handler(context) {
      const server = servers.get(context.serverId);
      if (!server?.logChannels?.adminCalls) {
        await context.reply('Admin requests are not configured for this server.');
        return;
      }
      if (pending.has(server.id)) {
        await context.reply('An admin request is already being sent for this server.');
        return;
      }
      const remaining = (nextAllowed.get(server.id) ?? 0) - now();
      if (remaining > 0) {
        await context.reply(
          `Please wait ${Math.ceil(remaining / 1000)}s before requesting admins again.`,
        );
        return;
      }

      pending.add(server.id); // Reserve before the first await: concurrent players cannot bypass it.
      let delivered = false;
      try {
        const payload = buildPayload(context, server, options.config);
        await withDeadline(timeoutMs, async (signal) => {
          const resolved = await options.resolveWebhookUrl(server, signal);
          signal.throwIfAborted(); // A late resolver must never send after the deadline.
          const response = await fetch(webhookUrl(resolved), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal,
            redirect: 'error',
          });
          // We need only the status; release the response stream without retaining message JSON.
          await response.body?.cancel();
          if (!response.ok) throw new Error('Admin-call webhook rejected the request');
        });
        nextAllowed.set(server.id, now() + cooldownMs);
        delivered = true;
      } catch {
        // Transport/resolver errors may contain webhook tokens. Never expose them in logs or chat.
        options.logger?.warn({ serverId: server.id }, 'Admin-call delivery failed');
      } finally {
        pending.delete(server.id);
      }
      await context.reply(
        delivered
          ? 'Requested admins.'
          : 'Could not confirm delivery of the admin request. Please try again later.',
      );
    },
  };
}
