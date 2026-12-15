import type { ModerationPolicyOptions } from './policy-types.js';

/** Channel lookup stays in the composition root; webhook tokens never enter policy audit rows. */
export function createPolicyWebhookPoster(
  resolveWebhookUrl: (channelId: string, signal: AbortSignal) => Promise<string | null>,
  fetcher: typeof globalThis.fetch = globalThis.fetch,
): ModerationPolicyOptions['postAudit'] {
  return async (channelId, payload, signal) => {
    const resolved = await resolveWebhookUrl(channelId, signal);
    if (!resolved || signal.aborted) throw new Error('Audit webhook unavailable');
    const url = new URL(resolved);
    if (
      url.protocol !== 'https:' ||
      url.hostname !== 'discord.com' ||
      url.username ||
      url.password ||
      url.port ||
      !/^\/api(?:\/v\d+)?\/webhooks\/\d+\/[A-Za-z0-9_-]+$/.test(url.pathname)
    )
      throw new Error('Invalid audit webhook');
    url.search = '';
    url.hash = '';
    url.searchParams.set('wait', 'true');
    const response = await fetcher(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
      redirect: 'error',
    });
    const accepted = response.ok;
    try {
      void response.body?.cancel().catch(() => undefined);
    } catch {
      /* best-effort cleanup */
    }
    if (!accepted) throw new Error('Audit webhook rejected notification');
  };
}
