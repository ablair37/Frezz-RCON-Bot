import { isValidPlayFabId } from '../../../db/index.js';
import { HistoryInputError } from './store.js';

export interface BanStatus {
  serverId: string;
  state: 'banned' | 'not-banned' | 'unavailable';
  durationMinutes?: number;
}
export interface BanLookupOptions {
  manager: { send(serverId: string, command: string): Promise<string> };
  timeoutMs?: number;
  maxConcurrency?: number;
}

/** Legacy Rcon.getBannedPlayers uses newline-separated "PlayFabID, minutes" rows. */
export function parseBanList(reply: string, playerId: string): number | undefined {
  if (!isValidPlayFabId(playerId)) throw new HistoryInputError('Invalid PlayFab ID.');
  let duration: number | undefined;
  for (const line of reply
    .split(/\r?\n/)
    .map((value) => value.trim())
    .filter(Boolean)) {
    const match = /^([a-f0-9]{14,16}),\s*(\d+)$/i.exec(line);
    if (!match || !Number.isSafeInteger(Number(match[2])))
      throw new Error('Unrecognized banlist response');
    if (match[1]!.toUpperCase() === playerId.toUpperCase()) duration = Number(match[2]);
  }
  return duration;
}

async function withTimeout<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Ban lookup timed out')), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function lookupBans(
  playerId: string,
  serverIds: readonly string[],
  options: BanLookupOptions,
): Promise<BanStatus[]> {
  if (!isValidPlayFabId(playerId)) throw new HistoryInputError('Invalid PlayFab ID.');
  const concurrency = options.maxConcurrency ?? 4;
  const timeoutMs = options.timeoutMs ?? 5000;
  if (
    !Number.isSafeInteger(concurrency) ||
    concurrency < 1 ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0
  )
    throw new HistoryInputError('Invalid ban lookup limits.');
  const results: BanStatus[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, serverIds.length) }, async () => {
      while (next < serverIds.length) {
        const index = next++;
        const serverId = serverIds[index]!;
        try {
          const reply = await withTimeout(options.manager.send(serverId, 'banlist'), timeoutMs);
          const durationMinutes = parseBanList(reply, playerId);
          results[index] = {
            serverId,
            state: durationMinutes === undefined ? 'not-banned' : 'banned',
            durationMinutes,
          };
        } catch {
          results[index] = { serverId, state: 'unavailable' };
        }
      }
    }),
  );
  return results;
}
