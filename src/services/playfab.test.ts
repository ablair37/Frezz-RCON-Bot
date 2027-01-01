import { describe, expect, it, vi } from 'vitest';
import { PlayerCacheModel, type PlayerCache } from '../db/index.js';
import {
  DEFAULT_PLAYFAB_TITLE_ID,
  PLAYFAB_STEAM_BATCH_LIMIT,
  PlayFabApiError,
  PlayFabConfigError,
  PlayFabInvalidIdError,
  PlayFabService,
  PlayFabTimeoutError,
  SteamApiError,
  createPlayFabService,
  isValidPlayFabId,
  isValidSteamId64,
  normalizePlayFabId,
  normalizeSteamId64,
  parsePlayerId,
  type PlayerCacheModelLike,
} from './index.js';
import { createFakeMordhauPlayFab } from './fixtures/mordhau-playfab.js';

const PLAYFAB_16 = '8DB047B901A3A6D0';
const PLAYFAB_15 = '909275ECE8FEDDB';
const PLAYFAB_14 = '1234567890ABCD';
const STEAM_1 = '76561198012345678';
const STEAM_2 = '76561198087654321';
const DISCORD_SNOWFLAKE_17 = '10000000000000001';
const DISCORD_SNOWFLAKE_18 = '100000000000000001';

function requestUrl(input: Parameters<typeof globalThis.fetch>[0]): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function requestJson<T>(init?: RequestInit): T {
  const raw = typeof init?.body === 'string' ? init.body : '{}';
  return JSON.parse(raw) as T;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function playFabOk(data: unknown): Response {
  return jsonResponse({ code: 200, status: 'OK', data });
}

function playFabError(
  status: number,
  errorCode: number,
  error: string,
  errorMessage: string,
): Response {
  return jsonResponse({ code: status, status: error, errorCode, error, errorMessage }, status);
}

interface FakeCacheStore {
  model: PlayerCacheModelLike;
  docs: Map<string, PlayerCache>;
  findCalls: Array<Record<string, unknown>>;
  updateOneCalls: Array<{
    filter: Record<string, unknown>;
    update: Record<string, unknown>;
    options?: { upsert?: boolean };
  }>;
  bulkWriteCalls: number;
}

function createFakeCacheModel(initial: PlayerCache[] = [], withBulkWrite = true): FakeCacheStore {
  const docs = new Map<string, PlayerCache>();
  for (const doc of initial) {
    docs.set(doc.playFabId.toUpperCase(), { ...doc });
  }

  const findCalls: Array<Record<string, unknown>> = [];
  const updateOneCalls: FakeCacheStore['updateOneCalls'] = [];
  let bulkWriteCalls = 0;

  const applyUpdate = (filter: Record<string, unknown>, update: Record<string, unknown>): void => {
    const key = (typeof filter.playFabId === 'string' ? filter.playFabId : '').toUpperCase();
    const existing = docs.get(key);
    const setFields = (update.$set ?? {}) as Partial<PlayerCache>;
    const setOnInsert = (update.$setOnInsert ?? {}) as Partial<PlayerCache>;
    const next: PlayerCache = {
      playFabId: setFields.playFabId ?? existing?.playFabId ?? key,
      ...(setFields.steamId !== undefined
        ? { steamId: setFields.steamId }
        : existing?.steamId !== undefined
          ? { steamId: existing.steamId }
          : {}),
      name: setFields.name ?? existing?.name ?? '',
      ...(setFields.avatarUrl !== undefined
        ? { avatarUrl: setFields.avatarUrl }
        : existing?.avatarUrl !== undefined
          ? { avatarUrl: existing.avatarUrl }
          : {}),
      previousNames:
        existing?.previousNames ??
        (Array.isArray(setOnInsert.previousNames) ? [...setOnInsert.previousNames] : []),
      platformIds: setFields.platformIds ?? existing?.platformIds ?? [],
      updatedAt: setFields.updatedAt ?? existing?.updatedAt ?? new Date(),
      expiresAt: setFields.expiresAt ?? existing?.expiresAt ?? new Date(),
    };
    docs.set(next.playFabId.toUpperCase(), next);
  };

  const model: PlayerCacheModelLike = {
    find(filter: Record<string, unknown>) {
      findCalls.push(filter);
      return {
        lean: async () => {
          const playFabIn = (filter.playFabId as { $in?: string[] } | undefined)?.$in;
          const steamIn = (filter.steamId as { $in?: string[] } | undefined)?.$in;
          const gtDate = (filter.expiresAt as { $gt?: Date } | undefined)?.$gt;
          const matched: PlayerCache[] = [];
          for (const doc of docs.values()) {
            if (playFabIn && !playFabIn.includes(doc.playFabId)) continue;
            if (steamIn && (!doc.steamId || !steamIn.includes(doc.steamId))) continue;
            if (gtDate && doc.expiresAt.getTime() <= gtDate.getTime()) continue;
            matched.push({ ...doc });
          }
          return Promise.resolve(matched);
        },
      };
    },
    updateOne(filter, update, options) {
      updateOneCalls.push({ filter, update, options });
      applyUpdate(filter, update);
      return Promise.resolve({ acknowledged: true });
    },
    ...(withBulkWrite
      ? {
          bulkWrite(operations) {
            bulkWriteCalls += 1;
            for (const op of operations) {
              applyUpdate(op.updateOne.filter, op.updateOne.update);
            }
            return Promise.resolve({ acknowledged: true });
          },
        }
      : {}),
  };

  return {
    model,
    docs,
    findCalls,
    updateOneCalls,
    get bulkWriteCalls() {
      return bulkWriteCalls;
    },
  };
}

describe('PlayFab & Steam ID validation and normalization', () => {
  it('accepts and normalizes 14, 15, and 16-char hex PlayFab IDs to uppercase', () => {
    expect(isValidPlayFabId(PLAYFAB_14.toLowerCase())).toBe(true);
    expect(isValidPlayFabId(PLAYFAB_15.toLowerCase())).toBe(true);
    expect(isValidPlayFabId(`  ${PLAYFAB_16.toLowerCase()}  `)).toBe(true);

    expect(normalizePlayFabId(PLAYFAB_14.toLowerCase())).toBe(PLAYFAB_14);
    expect(normalizePlayFabId(` ${PLAYFAB_15.toLowerCase()} `)).toBe(PLAYFAB_15);
    expect(normalizePlayFabId(PLAYFAB_16.toLowerCase())).toBe(PLAYFAB_16);

    expect(parsePlayerId(` ${PLAYFAB_15.toLowerCase()} `)).toEqual({
      kind: 'playfab',
      id: PLAYFAB_15,
    });
  });

  it('accepts valid individual SteamID64 range and rejects malformed IDs, out-of-range values, and 17/18-digit Discord snowflakes', () => {
    // Valid individual SteamID64 values including exact lower and upper bounds.
    for (const valid of [STEAM_1, '76561197960265728', '76561202255233023']) {
      expect(isValidSteamId64(valid)).toBe(true);
      expect(normalizeSteamId64(`  ${valid}  `)).toBe(valid);
      expect(parsePlayerId(`  ${valid}  `)).toEqual({ kind: 'steam', id: valid });
    }

    // 13-char hex, non-7656 17-digit numbers (including 17-digit Discord snowflakes),
    // out-of-range 7656* 17-digit numbers, 18-digit Discord snowflakes, and garbage.
    for (const bad of [
      '',
      '   ',
      '1234567890ABC',
      '1234567890ABCDEF1',
      'ZZZZZZZZZZZZZZZZ',
      DISCORD_SNOWFLAKE_17,
      DISCORD_SNOWFLAKE_18,
      '12345678901234567',
      '99999999999999999',
      '76560000000000000', // below individual min
      '76561197960265727', // min - 1
      '76561202255233024', // max + 1
      '76569999999999999', // above individual max
      '7656119801234567', // 16 digits — valid PlayFab hex, NOT SteamID64
      '765611980123456789', // 18 digits
    ]) {
      expect(isValidSteamId64(bad)).toBe(false);
      expect(normalizeSteamId64(bad)).toBeNull();
    }

    for (const badAny of [
      '',
      '   ',
      'short',
      '1234567890ABC',
      'not-a-valid-id',
      DISCORD_SNOWFLAKE_17,
      DISCORD_SNOWFLAKE_18,
      '12345678901234567',
      '99999999999999999',
      '76561197960265727',
      '76561202255233024',
    ]) {
      expect(parsePlayerId(badAny)).toBeNull();
    }
  });

  it('throws PlayFabInvalidIdError before making any network calls on invalid IDs', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    const service = createPlayFabService({
      playFabCustomId: 'custom-id',
      fetch: fetchMock,
    });

    await expect(service.lookupPlayer(DISCORD_SNOWFLAKE_17)).rejects.toBeInstanceOf(
      PlayFabInvalidIdError,
    );
    await expect(service.lookupPlayer(DISCORD_SNOWFLAKE_18)).rejects.toBeInstanceOf(
      PlayFabInvalidIdError,
    );
    await expect(service.lookupPlayer('76561197960265727')).rejects.toBeInstanceOf(
      PlayFabInvalidIdError,
    );
    await expect(service.lookupByPlayFabId('not-hex')).rejects.toBeInstanceOf(
      PlayFabInvalidIdError,
    );
    await expect(service.lookupBySteamId('12345')).rejects.toBeInstanceOf(PlayFabInvalidIdError);
    await expect(service.resolveSteamId('abc')).rejects.toBeInstanceOf(PlayFabInvalidIdError);
    await expect(service.lookupPlayers([PLAYFAB_16, 'bad-id'])).rejects.toBeInstanceOf(
      PlayFabInvalidIdError,
    );
    await expect(service.lookupSteamProfile('12345')).rejects.toBeInstanceOf(PlayFabInvalidIdError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('PlayFabService configuration and HTTPS enforcement', () => {
  it('rejects non-HTTPS Steam or PlayFab base URLs', () => {
    expect(
      () =>
        new PlayFabService({
          playFabCustomId: 'custom-id',
          steamApiBaseUrl: 'http://api.steampowered.com',
        }),
    ).toThrow(PlayFabConfigError);

    expect(
      () =>
        new PlayFabService({
          playFabCustomId: 'custom-id',
          playFabBaseUrl: 'http://12d56.playfabapi.com',
        }),
    ).toThrow(PlayFabConfigError);
  });

  it('fails cleanly with PlayFabConfigError when PlayFab credentials are missing', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    const service = new PlayFabService({ fetch: fetchMock });

    await expect(service.lookupByPlayFabId(PLAYFAB_16)).rejects.toBeInstanceOf(PlayFabConfigError);
    await expect(service.resolveSteamId(STEAM_1)).rejects.toBeInstanceOf(PlayFabConfigError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns null / empty map gracefully for Steam lookups when STEAM_API_KEY is absent', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    const service = new PlayFabService({
      playFabCustomId: 'custom-id',
      fetch: fetchMock,
    });

    await expect(service.lookupSteamProfile(STEAM_1)).resolves.toBeNull();
    await expect(service.lookupSteamProfiles([STEAM_1, STEAM_2])).resolves.toEqual(new Map());
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('accepts real Mongoose PlayerCacheModel directly as cacheModel', () => {
    const service = new PlayFabService({
      playFabCustomId: 'custom-id',
      cacheModel: PlayerCacheModel,
    });
    expect(service).toBeInstanceOf(PlayFabService);
  });
});

describe('PlayFabService single lookup (SteamID -> PlayFab ID -> profile)', () => {
  it('resolves SteamID -> PlayFab ID -> profile and enriches via HTTPS Steam API', async () => {
    const requests: Array<{ url: string; headers?: RequestInit['headers']; body?: string }> = [];
    const fetchMock = vi.fn<typeof globalThis.fetch>((input, init) => {
      const url = requestUrl(input);
      requests.push({
        url,
        headers: init?.headers,
        body: typeof init?.body === 'string' ? init.body : undefined,
      });

      if (url.endsWith('/Client/LoginWithCustomID')) {
        return Promise.resolve(playFabOk({ SessionTicket: 'ticket-1' }));
      }
      if (url.endsWith('/Client/GetPlayFabIDsFromSteamIDs')) {
        return Promise.resolve(
          playFabOk({
            Data: [{ SteamStringId: STEAM_1, PlayFabId: PLAYFAB_15.toLowerCase() }],
          }),
        );
      }
      if (url.endsWith('/Client/GetPlayerProfile')) {
        return Promise.resolve(
          playFabOk({
            PlayerProfile: {
              DisplayName: 'SirKnight',
              LinkedAccounts: [{ Platform: 'Steam', PlatformUserId: STEAM_1 }],
            },
          }),
        );
      }
      if (url.startsWith('https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v0002/')) {
        return Promise.resolve(
          jsonResponse({
            response: {
              players: [
                {
                  steamid: STEAM_1,
                  personaname: 'SirKnightSteam',
                  avatarfull: 'https://avatars.steamstatic.com/knight_full.jpg',
                  profileurl: 'https://steamcommunity.com/profiles/76561198012345678/',
                },
              ],
            },
          }),
        );
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });

    const fakeCache = createFakeCacheModel();
    let currentTime = 1_700_000_000_000;
    const service = new PlayFabService({
      playFabCustomId: 'bot-custom-id',
      steamApiKey: 'steam-secret-key',
      cacheModel: fakeCache.model,
      cacheTtlMs: 60_000,
      fetch: fetchMock,
      now: () => currentTime,
    });

    const profile = await service.lookupPlayer(STEAM_1);
    expect(profile).not.toBeNull();
    expect(profile).toMatchObject({
      playFabId: PLAYFAB_15,
      steamId: STEAM_1,
      name: 'SirKnight',
      avatarUrl: 'https://avatars.steamstatic.com/knight_full.jpg',
      previousNames: [],
      platformIds: [
        { platform: 'playfab', id: PLAYFAB_15 },
        { platform: 'steam', id: STEAM_1 },
      ],
    });
    expect(profile!.updatedAt.getTime()).toBe(currentTime);
    expect(profile!.expiresAt.getTime()).toBe(currentTime + 60_000);

    // Verify default Mordhau Title ID and strictly HTTPS URLs for every request.
    expect(requests.every((r) => r.url.startsWith('https://'))).toBe(true);
    expect(requests[0]!.url).toBe(
      `https://${DEFAULT_PLAYFAB_TITLE_ID.toLowerCase()}.playfabapi.com/Client/LoginWithCustomID`,
    );
    const steamReq = requests.find((r) => r.url.includes('api.steampowered.com'));
    expect(steamReq).toBeDefined();
    expect(steamReq!.url.startsWith('https://api.steampowered.com/')).toBe(true);

    // Persisted into L2 MongoDB cache.
    expect(fakeCache.docs.get(PLAYFAB_15)).toMatchObject({
      playFabId: PLAYFAB_15,
      steamId: STEAM_1,
      name: 'SirKnight',
      avatarUrl: 'https://avatars.steamstatic.com/knight_full.jpg',
    });

    // Subsequent lookup by lowercase PlayFab ID hits L1 cache with zero extra HTTP or DB calls.
    const callsBefore = fetchMock.mock.calls.length;
    const dbReadsBefore = fakeCache.findCalls.length;
    const cached = await service.lookupPlayer(PLAYFAB_15.toLowerCase());
    expect(cached?.playFabId).toBe(PLAYFAB_15);
    expect(fetchMock).toHaveBeenCalledTimes(callsBefore);
    expect(fakeCache.findCalls).toHaveLength(dbReadsBefore);

    // Advance past TTL: L1 and L2 both expire, forcing a fresh API lookup (reusing session ticket).
    currentTime += 60_001;
    const refreshed = await service.lookupByPlayFabId(PLAYFAB_15);
    expect(refreshed?.name).toBe('SirKnight');
    expect(fetchMock.mock.calls.length).toBeGreaterThan(callsBefore);
    // Session ticket was reused (LoginWithCustomID called only once).
    const loginCalls = requests.filter((r) => r.url.endsWith('/Client/LoginWithCustomID'));
    expect(loginCalls).toHaveLength(1);
  });

  it('supports PlayFab Server API mode with X-SecretKey and GetUserAccountInfo fallback', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>((input, init) => {
      const url = requestUrl(input);
      const headers = new Headers(init?.headers);
      expect(headers.get('X-SecretKey')).toBe('secret-server-key');

      if (url.endsWith('/Server/GetPlayerProfile')) {
        // Profile has no DisplayName and omits LinkedAccounts -> triggers GetUserAccountInfo fallback.
        return Promise.resolve(playFabOk({ PlayerProfile: {} }));
      }
      if (url.endsWith('/Server/GetUserAccountInfo')) {
        return Promise.resolve(
          playFabOk({
            AccountInfo: {
              TitleInfo: {
                DisplayName: 'FallbackKnight',
                // Non-HTTPS avatar must be stripped to respect PlayerCacheModel HTTPS constraint.
                AvatarUrl: 'http://insecure.example.com/avatar.png',
              },
              SteamInfo: {
                SteamId: STEAM_2,
              },
            },
          }),
        );
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });

    const service = new PlayFabService({
      playFabSecretKey: 'secret-server-key',
      fetch: fetchMock,
    });

    const profile = await service.lookupByPlayFabId(PLAYFAB_16);
    expect(profile).toMatchObject({
      playFabId: PLAYFAB_16,
      steamId: STEAM_2,
      name: 'FallbackKnight',
    });
    expect(profile?.avatarUrl).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('preserves valid DisplayName from GetPlayerProfile when GetAccountInfo fallback returns AccountNotFound', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>((input) => {
      const url = requestUrl(input);
      if (url.endsWith('/Server/GetPlayerProfile')) {
        // Returns valid DisplayName but omits LinkedAccounts -> triggers GetUserAccountInfo fallback.
        return Promise.resolve(
          playFabOk({
            PlayerProfile: {
              DisplayName: 'KeptProfileName',
            },
          }),
        );
      }
      if (url.endsWith('/Server/GetUserAccountInfo')) {
        return Promise.resolve(playFabError(400, 1001, 'AccountNotFound', 'User not found'));
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });

    const service = new PlayFabService({
      playFabSecretKey: 'secret-server-key',
      fetch: fetchMock,
    });

    const profile = await service.lookupByPlayFabId(PLAYFAB_16);
    expect(profile).toMatchObject({
      playFabId: PLAYFAB_16,
      name: 'KeptProfileName',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('re-authenticates once when PlayFab client session ticket expires', async () => {
    let loginCount = 0;
    let profileCalls = 0;

    const fetchMock = vi.fn<typeof globalThis.fetch>((input, init) => {
      const url = requestUrl(input);
      const headers = new Headers(init?.headers);

      if (url.endsWith('/Client/LoginWithCustomID')) {
        loginCount += 1;
        return Promise.resolve(playFabOk({ SessionTicket: `ticket-${loginCount}` }));
      }
      if (url.endsWith('/Client/GetPlayerProfile')) {
        profileCalls += 1;
        if (headers.get('X-Authorization') === 'ticket-1') {
          return Promise.resolve(
            playFabError(401, 1027, 'ExpiredSessionTicket', 'Session ticket expired'),
          );
        }
        return Promise.resolve(
          playFabOk({
            PlayerProfile: {
              DisplayName: 'RecoveredPlayer',
              LinkedAccounts: [],
            },
          }),
        );
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });

    const service = new PlayFabService({
      playFabCustomId: 'bot-custom-id',
      fetch: fetchMock,
    });

    const profile = await service.lookupByPlayFabId(PLAYFAB_14);
    expect(profile?.name).toBe('RecoveredPlayer');
    expect(loginCount).toBe(2);
    expect(profileCalls).toBe(2);
  });

  it('continues returning PlayFab profile when Steam enrichment fails transiently', async () => {
    const warn = vi.fn();
    const fetchMock = vi.fn<typeof globalThis.fetch>((input) => {
      const url = requestUrl(input);
      if (url.endsWith('/Server/GetPlayerProfile')) {
        return Promise.resolve(
          playFabOk({
            PlayerProfile: {
              DisplayName: 'PlayFabOnlyName',
              LinkedAccounts: [{ Platform: 'Steam', PlatformUserId: STEAM_1 }],
            },
          }),
        );
      }
      if (url.includes('api.steampowered.com')) {
        return Promise.resolve(new Response('Steam down', { status: 503 }));
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });

    const service = new PlayFabService({
      playFabSecretKey: 'srv-key',
      steamApiKey: 'steam-key',
      fetch: fetchMock,
      logger: { warn },
    });

    const profile = await service.lookupByPlayFabId(PLAYFAB_16);
    expect(profile).toMatchObject({
      playFabId: PLAYFAB_16,
      steamId: STEAM_1,
      name: 'PlayFabOnlyName',
    });
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('Two-tier caching, LRU bounds, and single-flight deduplication', () => {
  it('hydrates L1 from L2 MongoDB PlayerCacheModel without hitting PlayFab API', async () => {
    const nowMs = 1_700_000_000_000;
    const fakeCache = createFakeCacheModel([
      {
        playFabId: PLAYFAB_16,
        steamId: STEAM_1,
        name: 'PersistedHero',
        avatarUrl: 'https://avatars.steamstatic.com/hero.jpg',
        previousNames: ['OldHero'],
        platformIds: [
          { platform: 'playfab', id: PLAYFAB_16 },
          { platform: 'steam', id: STEAM_1 },
        ],
        updatedAt: new Date(nowMs - 5_000),
        expiresAt: new Date(nowMs + 30_000),
      },
    ]);

    const fetchMock = vi.fn<typeof globalThis.fetch>();
    const service = new PlayFabService({
      playFabSecretKey: 'srv-key',
      cacheModel: fakeCache.model,
      cacheTtlMs: 60_000,
      fetch: fetchMock,
      now: () => nowMs,
    });

    const bySteam = await service.lookupBySteamId(STEAM_1);
    expect(bySteam).toMatchObject({
      playFabId: PLAYFAB_16,
      steamId: STEAM_1,
      name: 'PersistedHero',
      previousNames: ['OldHero'],
    });
    // Expiry clamped to the remaining L2 expiresAt (nowMs + 30_000).
    expect(bySteam?.expiresAt.getTime()).toBe(nowMs + 30_000);
    expect(fetchMock).not.toHaveBeenCalled();

    // Now served from L1 without hitting L2 again.
    const readsBefore = fakeCache.findCalls.length;
    const byPlayFab = await service.lookupByPlayFabId(PLAYFAB_16);
    expect(byPlayFab?.name).toBe('PersistedHero');
    expect(fakeCache.findCalls).toHaveLength(readsBefore);
  });

  it('evicts least-recently-used entries when L1 exceeds maxCacheEntries', async () => {
    const ids = ['AAAAAAAAAAAAAA01', 'AAAAAAAAAAAAAA02', 'AAAAAAAAAAAAAA03'];
    const fetchMock = vi.fn<typeof globalThis.fetch>((_input, init) => {
      const body = requestJson<{ PlayFabId: string }>(init);
      return Promise.resolve(
        playFabOk({
          PlayerProfile: {
            DisplayName: `Player_${body.PlayFabId}`,
            LinkedAccounts: [],
          },
        }),
      );
    });

    const service = new PlayFabService({
      playFabSecretKey: 'srv-key',
      maxCacheEntries: 2,
      fetch: fetchMock,
    });

    await service.lookupByPlayFabId(ids[0]!);
    await service.lookupByPlayFabId(ids[1]!);
    expect(service.memoryCacheSize).toBe(2);

    // Touch ids[0] so ids[1] becomes least recently used.
    await service.lookupByPlayFabId(ids[0]!);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Insert ids[2] -> evicts ids[1], keeps ids[0] and ids[2].
    await service.lookupByPlayFabId(ids[2]!);
    expect(service.memoryCacheSize).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // ids[0] still cached.
    await service.lookupByPlayFabId(ids[0]!);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // ids[1] was evicted -> fetches again.
    await service.lookupByPlayFabId(ids[1]!);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('deduplicates concurrent in-flight requests (single-flight)', async () => {
    let resolveGate!: (response: Response) => void;
    const gatePromise = new Promise<Response>((resolve) => {
      resolveGate = resolve;
    });
    const fetchMock = vi.fn<typeof globalThis.fetch>(() => gatePromise);

    const service = new PlayFabService({
      playFabSecretKey: 'srv-key',
      fetch: fetchMock,
    });

    const p1 = service.lookupByPlayFabId(PLAYFAB_16.toLowerCase());
    const p2 = service.lookupByPlayFabId(PLAYFAB_16);
    const p3 = service.lookupPlayers([PLAYFAB_16]);

    // Allow the async L2 check microtask to reach fetch before releasing the gate.
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveGate(
      playFabOk({
        PlayerProfile: {
          DisplayName: 'SingleFlightUser',
          LinkedAccounts: [],
        },
      }),
    );

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1?.name).toBe('SingleFlightUser');
    expect(r2?.name).toBe('SingleFlightUser');
    expect(r3.get(PLAYFAB_16)?.name).toBe('SingleFlightUser');
    // Cloned per caller so mutating one result cannot corrupt the cache.
    r1!.name = 'Mutated';
    expect((await service.lookupByPlayFabId(PLAYFAB_16))?.name).toBe('SingleFlightUser');
  });
});

describe('Batch lookups and chunking', () => {
  it('chunks >25 SteamIDs into PlayFab batches of 25, deduplicates inputs, and batches L2 upserts', async () => {
    const steamIds = Array.from({ length: PLAYFAB_STEAM_BATCH_LIMIT + 5 }, (_, i) =>
      String(76561198000000000n + BigInt(i)),
    );
    const playFabForIndex = (i: number): string =>
      `ABCDEF012345${i.toString(16).toUpperCase().padStart(4, '0')}`;

    const steamBatchSizes: number[] = [];
    const steamSummarySizes: number[] = [];

    const fetchMock = vi.fn<typeof globalThis.fetch>((input, init) => {
      const url = requestUrl(input);
      if (url.endsWith('/Server/GetPlayFabIDsFromSteamIDs')) {
        const body = requestJson<{ SteamStringIDs: string[] }>(init);
        steamBatchSizes.push(body.SteamStringIDs.length);
        return Promise.resolve(
          playFabOk({
            Data: body.SteamStringIDs.map((sid) => {
              const idx = steamIds.indexOf(sid);
              return { SteamStringId: sid, PlayFabId: playFabForIndex(idx) };
            }),
          }),
        );
      }
      if (url.endsWith('/Server/GetPlayerProfile')) {
        const body = requestJson<{ PlayFabId: string }>(init);
        return Promise.resolve(
          playFabOk({
            PlayerProfile: {
              DisplayName: `Player_${body.PlayFabId}`,
              LinkedAccounts: [],
            },
          }),
        );
      }
      if (url.startsWith('https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v0002/')) {
        const parsed = new URL(url);
        const ids = (parsed.searchParams.get('steamids') ?? '').split(',').filter(Boolean);
        steamSummarySizes.push(ids.length);
        return Promise.resolve(
          jsonResponse({
            response: {
              players: ids.map((sid) => ({
                steamid: sid,
                personaname: `Steam_${sid}`,
                avatarfull: `https://avatars.steamstatic.com/${sid}.jpg`,
              })),
            },
          }),
        );
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });

    const fakeCache = createFakeCacheModel();
    const service = new PlayFabService({
      playFabSecretKey: 'srv-key',
      steamApiKey: 'steam-key',
      cacheModel: fakeCache.model,
      maxConcurrency: 6,
      fetch: fetchMock,
    });

    // Include duplicate SteamIDs and an equivalent PlayFab ID in the same batch.
    const results = await service.lookupPlayers([
      ...steamIds,
      steamIds[0]!,
      `  ${steamIds[1]!}  `,
      playFabForIndex(0).toLowerCase(),
    ]);

    // 30 unique SteamIDs -> chunked into 25 + 5.
    expect(steamBatchSizes).toEqual([25, 5]);
    // All 30 Steam summaries fetched in a single HTTPS request (< 100 limit).
    expect(steamSummarySizes).toEqual([30]);
    // Result map contains all 30 SteamIDs + the explicit PlayFab ID key (31 keys).
    expect(results.size).toBe(31);
    expect(results.get(steamIds[0]!)?.playFabId).toBe(playFabForIndex(0));
    expect(results.get(playFabForIndex(0))?.steamId).toBe(steamIds[0]);
    expect(results.get(steamIds[29]!)?.avatarUrl).toBe(
      `https://avatars.steamstatic.com/${steamIds[29]!}.jpg`,
    );
    // Persisted via one bulkWrite call instead of 30 individual updateOne calls.
    expect(fakeCache.bulkWriteCalls).toBe(1);
    expect(fakeCache.docs.size).toBe(30);
  });

  it('deduplicates when a batch requests both a PlayFab ID and its SteamID64 without N+1 profile calls', async () => {
    let profileFetchCount = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>((input) => {
      const url = requestUrl(input);
      if (url.endsWith('/Server/GetPlayFabIDsFromSteamIDs')) {
        return Promise.resolve(
          playFabOk({ Data: [{ SteamStringId: STEAM_1, PlayFabId: PLAYFAB_16 }] }),
        );
      }
      if (url.endsWith('/Server/GetPlayerProfile')) {
        profileFetchCount += 1;
        return Promise.resolve(
          playFabOk({
            PlayerProfile: {
              DisplayName: 'DualKeyedPlayer',
              LinkedAccounts: [{ Platform: 'Steam', PlatformUserId: STEAM_1 }],
            },
          }),
        );
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });

    const service = new PlayFabService({
      playFabSecretKey: 'srv-key',
      fetch: fetchMock,
    });

    const map = await service.lookupPlayers([PLAYFAB_16.toLowerCase(), STEAM_1]);
    expect(profileFetchCount).toBe(1);
    expect(map.get(PLAYFAB_16)?.name).toBe('DualKeyedPlayer');
    expect(map.get(STEAM_1)?.name).toBe('DualKeyedPlayer');
  });
});

describe('Failure non-caching and error handling', () => {
  it('never caches HTTP 5xx, network errors, timeouts, or not-found/empty results', async () => {
    const fakeCache = createFakeCacheModel();
    let mode: 'http500' | 'timeout' | 'notFound' | 'emptyName' | 'ok' = 'http500';

    const fetchMock = vi.fn<typeof globalThis.fetch>(() => {
      if (mode === 'http500') {
        return Promise.resolve(new Response('Internal Server Error', { status: 500 }));
      }
      if (mode === 'timeout') {
        const timeoutErr = new DOMException(
          'The operation was aborted due to timeout',
          'TimeoutError',
        );
        return Promise.reject(timeoutErr);
      }
      if (mode === 'notFound') {
        return Promise.resolve(playFabError(400, 1001, 'AccountNotFound', 'User not found'));
      }
      if (mode === 'emptyName') {
        return Promise.resolve(
          playFabOk({ PlayerProfile: { DisplayName: '   ', LinkedAccounts: [] } }),
        );
      }
      return Promise.resolve(
        playFabOk({
          PlayerProfile: {
            DisplayName: 'EventuallyFound',
            LinkedAccounts: [],
          },
        }),
      );
    });

    const service = new PlayFabService({
      playFabSecretKey: 'srv-key',
      cacheModel: fakeCache.model,
      requestTimeoutMs: 500,
      fetch: fetchMock,
    });

    // 1. HTTP 500 throws PlayFabApiError and does NOT cache.
    await expect(service.lookupByPlayFabId(PLAYFAB_16)).rejects.toBeInstanceOf(PlayFabApiError);
    expect(service.memoryCacheSize).toBe(0);
    expect(fakeCache.docs.size).toBe(0);

    // 2. Timeout throws PlayFabTimeoutError and does NOT cache.
    mode = 'timeout';
    await expect(service.lookupByPlayFabId(PLAYFAB_16)).rejects.toBeInstanceOf(PlayFabTimeoutError);
    expect(service.memoryCacheSize).toBe(0);
    expect(fakeCache.docs.size).toBe(0);

    // 3. Not-found returns null and does NOT cache.
    mode = 'notFound';
    await expect(service.lookupByPlayFabId(PLAYFAB_16)).resolves.toBeNull();
    expect(service.memoryCacheSize).toBe(0);
    expect(fakeCache.docs.size).toBe(0);

    // 4. Empty DisplayName (from both GetPlayerProfile and GetUserAccountInfo) returns null and does NOT cache.
    mode = 'emptyName';
    await expect(service.lookupByPlayFabId(PLAYFAB_16)).resolves.toBeNull();
    expect(service.memoryCacheSize).toBe(0);
    expect(fakeCache.docs.size).toBe(0);

    // 5. Once upstream recovers, the next lookup succeeds and caches.
    mode = 'ok';
    const recovered = await service.lookupByPlayFabId(PLAYFAB_16);
    expect(recovered?.name).toBe('EventuallyFound');
    expect(service.memoryCacheSize).toBe(1);
    expect(fakeCache.docs.size).toBe(1);
  });

  it('never caches unresolved SteamIDs and allows retry on next lookup', async () => {
    let linked = false;
    const fetchMock = vi.fn<typeof globalThis.fetch>((input) => {
      const url = requestUrl(input);
      if (url.endsWith('/Server/GetPlayFabIDsFromSteamIDs')) {
        return Promise.resolve(
          playFabOk({
            Data: linked ? [{ SteamStringId: STEAM_1, PlayFabId: PLAYFAB_16 }] : [],
          }),
        );
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });

    const service = new PlayFabService({
      playFabSecretKey: 'srv-key',
      fetch: fetchMock,
    });

    await expect(service.resolveSteamId(STEAM_1)).resolves.toBeNull();
    linked = true;
    await expect(service.resolveSteamId(STEAM_1)).resolves.toBe(PLAYFAB_16);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('omits failed individual profiles in batch lookup without caching them while returning successes', async () => {
    const warn = vi.fn();
    const fakeCache = createFakeCacheModel();
    const fetchMock = vi.fn<typeof globalThis.fetch>((_input, init) => {
      const body = requestJson<{ PlayFabId: string }>(init);
      if (body.PlayFabId === PLAYFAB_15) {
        return Promise.resolve(new Response('Upstream error', { status: 502 }));
      }
      return Promise.resolve(
        playFabOk({
          PlayerProfile: {
            DisplayName: 'HealthyPlayer',
            LinkedAccounts: [],
          },
        }),
      );
    });

    const service = new PlayFabService({
      playFabSecretKey: 'srv-key',
      cacheModel: fakeCache.model,
      fetch: fetchMock,
      logger: { warn },
    });

    const batch = await service.lookupPlayers([PLAYFAB_16, PLAYFAB_15]);
    expect(batch.size).toBe(1);
    expect(batch.get(PLAYFAB_16)?.name).toBe('HealthyPlayer');
    expect(batch.has(PLAYFAB_15)).toBe(false);
    expect(service.memoryCacheSize).toBe(1);
    expect(fakeCache.docs.has(PLAYFAB_15)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('throws SteamApiError without leaking the Steam API key when direct Steam lookup fails', async () => {
    const secretKey = 'SUPER_SECRET_STEAM_KEY_999';
    const fetchMock = vi.fn<typeof globalThis.fetch>(() =>
      Promise.resolve(new Response('Forbidden', { status: 403 })),
    );

    const service = new PlayFabService({
      steamApiKey: secretKey,
      fetch: fetchMock,
    });

    let caught: unknown;
    try {
      await service.lookupSteamProfile(STEAM_1);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(SteamApiError);
    expect((caught as SteamApiError).status).toBe(403);
    expect((caught as SteamApiError).message).not.toContain(secretKey);
  });

  it('passes an AbortSignal timeout to fetch requests', async () => {
    let observedSignal: AbortSignal | null | undefined;
    const fetchMock = vi.fn<typeof globalThis.fetch>((_input, init) => {
      observedSignal = init?.signal;
      return Promise.resolve(
        playFabOk({
          PlayerProfile: {
            DisplayName: 'SignalChecked',
            LinkedAccounts: [],
          },
        }),
      );
    });

    const service = new PlayFabService({
      playFabSecretKey: 'srv-key',
      requestTimeoutMs: 2500,
      fetch: fetchMock,
    });

    await service.lookupByPlayFabId(PLAYFAB_16);
    expect(observedSignal).toBeInstanceOf(AbortSignal);
  });
});

describe('Player rank statistics lookup', () => {
  const statistics = {
    InfoResultPayload: {
      PlayerStatistics: [
        { StatisticName: 'TeamfightRank', Value: 1450 },
        { StatisticName: 'TeamfightRankSamples', Value: 12 },
        { StatisticName: 'DuelRank', Value: 1200 },
        { StatisticName: 'DuelRankSamples', Value: 4 },
      ],
    },
  };

  it('fetches, maps and TTL-caches rank statistics in Server API mode', async () => {
    const requests: { url: string; body: unknown }[] = [];
    const fetchMock = vi.fn<typeof globalThis.fetch>((input, init) => {
      const url = requestUrl(input);
      requests.push({ url, body: requestJson(init) });
      return Promise.resolve(playFabOk(statistics));
    });
    let nowMs = 1_700_000_000_000;
    const service = new PlayFabService({
      playFabSecretKey: 'srv-key',
      cacheTtlMs: 60_000,
      fetch: fetchMock,
      now: () => nowMs,
    });

    const stats = await service.lookupPlayerStats(PLAYFAB_16.toLowerCase());
    expect(stats).toEqual({
      teamfight: { mmr: 1450, fights: 12 },
      duel: { mmr: 1200, fights: 4 },
      casual: { mmr: 0, fights: 0 },
    });
    expect(requests[0]!.url).toBe(
      `https://${DEFAULT_PLAYFAB_TITLE_ID.toLowerCase()}.playfabapi.com/Server/GetPlayerCombinedInfo`,
    );
    expect(requests[0]!.body).toEqual({
      PlayFabId: PLAYFAB_16,
      InfoRequestParameters: { GetPlayerStatistics: true },
    });

    const cached = await service.lookupPlayerStats(PLAYFAB_16);
    expect(cached).toEqual(stats);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    cached!.duel.mmr = 99;
    expect((await service.lookupPlayerStats(PLAYFAB_16))!.duel.mmr).toBe(1200);

    nowMs += 60_001;
    await service.lookupPlayerStats(PLAYFAB_16);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('uses Client/GetPlayerCombinedInfo with the session ticket in client mode', async () => {
    const requests: { url: string; headers?: RequestInit['headers'] }[] = [];
    const fetchMock = vi.fn<typeof globalThis.fetch>((input, init) => {
      const url = requestUrl(input);
      requests.push({ url, headers: init?.headers });
      if (url.endsWith('/Client/LoginWithCustomID')) {
        return Promise.resolve(playFabOk({ SessionTicket: 'ticket-stats' }));
      }
      return Promise.resolve(playFabOk({ InfoResultPayload: { PlayerStatistics: [] } }));
    });
    const service = new PlayFabService({
      playFabCustomId: 'custom-id',
      fetch: fetchMock,
    });

    const stats = await service.lookupPlayerStats(PLAYFAB_16);
    expect(stats).toEqual({
      teamfight: { mmr: 0, fights: 0 },
      duel: { mmr: 0, fights: 0 },
      casual: { mmr: 0, fights: 0 },
    });
    const statsRequest = requests.find((r) => r.url.endsWith('/Client/GetPlayerCombinedInfo'));
    expect(statsRequest).toBeDefined();
    expect(new Headers(statsRequest!.headers).get('X-Authorization')).toBe('ticket-stats');
    const statsRequestCount = requests.filter((r) =>
      r.url.endsWith('/Client/GetPlayerCombinedInfo'),
    ).length;
    await service.lookupPlayerStats(PLAYFAB_16);
    expect(requests.filter((r) => r.url.endsWith('/Client/GetPlayerCombinedInfo')).length).toBe(
      statsRequestCount,
    );
  });

  it('returns null without caching when PlayFab omits PlayerStatistics', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>(() =>
      Promise.resolve(playFabOk({ InfoResultPayload: {} })),
    );
    const service = new PlayFabService({ playFabSecretKey: 'srv-key', fetch: fetchMock });

    expect(await service.lookupPlayerStats(PLAYFAB_16)).toBeNull();
    expect(await service.lookupPlayerStats(PLAYFAB_16)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('never caches failed or timed-out statistics and succeeds after recovery', async () => {
    let mode: 'http500' | 'timeout' | 'ok' = 'http500';
    const fetchMock = vi.fn<typeof globalThis.fetch>(() => {
      if (mode === 'http500') {
        return Promise.resolve(new Response('Internal Server Error', { status: 500 }));
      }
      if (mode === 'timeout') {
        return Promise.reject(new DOMException('The operation was aborted', 'TimeoutError'));
      }
      return Promise.resolve(playFabOk(statistics));
    });
    const service = new PlayFabService({
      playFabSecretKey: 'srv-key',
      requestTimeoutMs: 500,
      fetch: fetchMock,
    });

    await expect(service.lookupPlayerStats(PLAYFAB_16)).rejects.toBeInstanceOf(PlayFabApiError);
    mode = 'timeout';
    await expect(service.lookupPlayerStats(PLAYFAB_16)).rejects.toBeInstanceOf(PlayFabTimeoutError);
    mode = 'ok';
    const recovered = await service.lookupPlayerStats(PLAYFAB_16);
    expect(recovered!.teamfight).toEqual({ mmr: 1450, fights: 12 });
    const callsBefore = fetchMock.mock.calls.length;
    await service.lookupPlayerStats(PLAYFAB_16);
    expect(fetchMock.mock.calls.length).toBe(callsBefore);
  });

  it('rejects invalid PlayFab IDs before making requests', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    const service = new PlayFabService({ playFabSecretKey: 'srv-key', fetch: fetchMock });

    await expect(service.lookupPlayerStats('not-an-id')).rejects.toBeInstanceOf(
      PlayFabInvalidIdError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('Server listing (GetCurrentGames)', () => {
  function listingFetch(games: unknown, options: { expireFirstTicket?: boolean } = {}) {
    let logins = 0;
    let listCalls = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>((input, init) => {
      const url = requestUrl(input);
      if (url.endsWith('/Client/LoginWithCustomID')) {
        logins += 1;
        return Promise.resolve(playFabOk({ SessionTicket: `ticket-${logins}` }));
      }
      if (url.endsWith('/Client/GetCurrentGames')) {
        listCalls += 1;
        const headers = new Headers(init?.headers);
        if (options.expireFirstTicket && headers.get('X-Authorization') === 'ticket-1') {
          return Promise.resolve(
            playFabError(401, 1027, 'ExpiredSessionTicket', 'Session ticket expired'),
          );
        }
        return Promise.resolve(playFabOk(games));
      }
      return Promise.resolve(jsonResponse({}, 404));
    });
    return { fetchMock, counts: () => ({ logins, listCalls }) };
  }

  it('maps each listed server to its address, run time and mod IDs', async () => {
    const { fetchMock } = listingFetch({
      Games: [
        {
          ServerIPV4Address: '203.0.113.4',
          ServerPort: 7737,
          RunTime: 4210,
          Tags: { IsModded: 'true', Mods: '1001, 1002,1003', ServerName: 'Duels' },
        },
        {
          ServerIPV4Address: '203.0.113.5',
          ServerPort: 7777,
          Tags: { IsModded: 'false', Mods: '' },
        },
        { ServerIPV4Address: '203.0.113.6', ServerPort: 7778, RunTime: null, Tags: null },
        { ServerPort: 7779, Tags: { Mods: '1' } },
      ],
    });
    const service = new PlayFabService({ playFabCustomId: 'custom', fetch: fetchMock });

    await expect(service.listGameServers()).resolves.toEqual([
      {
        host: '203.0.113.4',
        port: 7737,
        runTime: 4210,
        modIds: ['1001', '1002', '1003'],
        isModded: true,
      },
      { host: '203.0.113.5', port: 7777, runTime: null, modIds: [], isModded: false },
      { host: '203.0.113.6', port: 7778, runTime: null, modIds: null, isModded: null },
    ]);
  });

  it('reads "no mods" only from an entry that says so, and unknown otherwise', async () => {
    const entry = (port: number, tags: unknown) => ({
      ServerIPV4Address: '203.0.113.20',
      ServerPort: port,
      ...(tags === undefined ? {} : { Tags: tags }),
    });
    const { fetchMock } = listingFetch({
      Games: [
        // How Mordhau lists a server without mods: no Mods tag, IsModded "false".
        entry(1, { IsModded: 'false' }),
        entry(2, { IsModded: 'true', Mods: '' }),
        // Unknown: nothing readable says which mods the server runs.
        entry(3, undefined),
        entry(4, []),
        entry(5, {}),
        entry(6, { IsModded: 'true' }),
        entry(7, { IsModded: 'false', Mods: 42 }),
        entry(8, { IsModded: 'false', Mods: { a: 1 } }),
      ],
    });
    const service = new PlayFabService({ playFabCustomId: 'custom', fetch: fetchMock });

    const listings = await service.listGameServers();

    expect(listings.map((listing) => [listing.port, listing.modIds])).toEqual([
      [1, []],
      [2, []],
      [3, null],
      [4, null],
      [5, null],
      [6, null],
      [7, null],
      [8, null],
    ]);
  });

  it('skips an odd entry instead of failing the listing, and reads other field shapes', async () => {
    const { fetchMock } = listingFetch({
      Games: [
        'not an object',
        null,
        { ServerIPV4Address: '203.0.113.7', ServerPort: 'seven', Tags: { Mods: '1' } },
        { ServerIPV4Address: '203.0.113.8', ServerPort: '7737', RunTime: '90', Tags: 'odd' },
        {
          ServerIPV4Address: '203.0.113.9',
          ServerPort: 7737,
          Tags: { Mods: [1001, ' 1002 ', ''] },
        },
      ],
    });
    const service = new PlayFabService({ playFabCustomId: 'custom', fetch: fetchMock });

    await expect(service.listGameServers()).resolves.toEqual([
      { host: '203.0.113.8', port: 7737, runTime: 90, modIds: null, isModded: null },
      { host: '203.0.113.9', port: 7737, runTime: null, modIds: ['1001', '1002'], isModded: null },
    ]);
  });

  it('reads the listing live every time and logs in again on an expired ticket', async () => {
    const { fetchMock, counts } = listingFetch({ Games: [] }, { expireFirstTicket: true });
    const service = new PlayFabService({ playFabCustomId: 'custom', fetch: fetchMock });

    await expect(service.listGameServers()).resolves.toEqual([]);
    await expect(service.listGameServers()).resolves.toEqual([]);
    expect(counts()).toEqual({ logins: 2, listCalls: 3 });
  });

  it('throws on a failed or malformed listing instead of reporting no servers', async () => {
    const malformed = listingFetch({ Games: 'nope' });
    await expect(
      new PlayFabService({
        playFabCustomId: 'custom',
        fetch: malformed.fetchMock,
      }).listGameServers(),
    ).rejects.toBeInstanceOf(PlayFabApiError);

    const missing = listingFetch({});
    await expect(
      new PlayFabService({ playFabCustomId: 'custom', fetch: missing.fetchMock }).listGameServers(),
    ).rejects.toBeInstanceOf(PlayFabApiError);

    const failing = vi.fn<typeof globalThis.fetch>(() =>
      Promise.resolve(playFabError(500, 1123, 'ServiceUnavailable', 'Try again')),
    );
    await expect(
      new PlayFabService({ playFabCustomId: 'custom', fetch: failing }).listGameServers(),
    ).rejects.toBeInstanceOf(PlayFabApiError);
  });

  it('needs the custom ID even when a secret key is set', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    const service = new PlayFabService({ playFabSecretKey: 'secret', fetch: fetchMock });

    await expect(service.listGameServers()).rejects.toBeInstanceOf(PlayFabConfigError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("Mordhau title's client profile constraints (#206)", () => {
  const knight = { playFabId: PLAYFAB_16, displayName: 'SirKnight', steamId: STEAM_1 };

  it('asks a client session only for the display name, so a lookup by PlayFab ID succeeds', async () => {
    const playFab = createFakeMordhauPlayFab([knight]);
    const service = new PlayFabService({ playFabCustomId: 'bot-custom-id', fetch: playFab.fetch });

    const profile = await service.lookupByPlayFabId(PLAYFAB_16);

    expect(playFab.profileConstraints).toEqual([{ ShowDisplayName: true }]);
    expect(profile).toMatchObject({ playFabId: PLAYFAB_16, name: 'SirKnight' });
    // Linked accounts and avatar are forbidden to clients, so Steam ID and avatar are unknown.
    expect(profile?.steamId).toBeUndefined();
    expect(profile?.avatarUrl).toBeUndefined();
  });

  it('keeps the Steam ID it was looked up by in client mode', async () => {
    const playFab = createFakeMordhauPlayFab([knight]);
    const service = new PlayFabService({ playFabCustomId: 'bot-custom-id', fetch: playFab.fetch });

    const profile = await service.lookupPlayer(STEAM_1);

    expect(profile).toMatchObject({ playFabId: PLAYFAB_16, steamId: STEAM_1, name: 'SirKnight' });
  });

  it('still asks the Server API for linked accounts and avatar', async () => {
    const constraints: unknown[] = [];
    const fetchMock = vi.fn<typeof globalThis.fetch>((input, init) => {
      const url = requestUrl(input);
      if (url.endsWith('/Server/GetPlayerProfile')) {
        constraints.push(requestJson<{ ProfileConstraints: unknown }>(init).ProfileConstraints);
        return Promise.resolve(
          playFabOk({
            PlayerProfile: {
              DisplayName: 'SirKnight',
              AvatarUrl: 'https://example.com/knight.png',
              LinkedAccounts: [{ Platform: 'Steam', PlatformUserId: STEAM_1 }],
            },
          }),
        );
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });
    const service = new PlayFabService({ playFabSecretKey: 'srv-key', fetch: fetchMock });

    const profile = await service.lookupByPlayFabId(PLAYFAB_16);

    expect(constraints).toEqual([
      { ShowDisplayName: true, ShowLinkedAccounts: true, ShowAvatarUrl: true },
    ]);
    expect(profile).toMatchObject({
      name: 'SirKnight',
      steamId: STEAM_1,
      avatarUrl: 'https://example.com/knight.png',
    });
  });

  it('falls back to account info for the name when the title rejects the profile request', async () => {
    const playFab = createFakeMordhauPlayFab([knight], { allowedConstraints: {} });
    const warn = vi.fn();
    const service = new PlayFabService({
      playFabCustomId: 'bot-custom-id',
      fetch: playFab.fetch,
      logger: { warn },
    });

    const profile = await service.lookupByPlayFabId(PLAYFAB_16);

    expect(profile).toMatchObject({ playFabId: PLAYFAB_16, name: 'SirKnight' });
    expect(playFab.endpoints).toContain('/Client/GetAccountInfo');
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ playFabId: PLAYFAB_16, endpoint: '/Client/GetPlayerProfile' }),
      'PlayFab rejected the profile view constraints; falling back to account info',
    );
  });

  it('applies the same fallback when the Server API rejects the profile request', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>((input) => {
      const url = requestUrl(input);
      if (url.endsWith('/Server/GetPlayerProfile')) {
        return Promise.resolve(
          playFabError(
            400,
            1303,
            'RequestViewConstraintParamsNotAllowed',
            'Invalid view constraints',
          ),
        );
      }
      if (url.endsWith('/Server/GetUserAccountInfo')) {
        return Promise.resolve(
          playFabOk({
            AccountInfo: {
              TitleInfo: { DisplayName: 'SirKnight' },
              SteamInfo: { SteamId: STEAM_1 },
            },
          }),
        );
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });
    const service = new PlayFabService({ playFabSecretKey: 'srv-key', fetch: fetchMock });

    const profile = await service.lookupByPlayFabId(PLAYFAB_16);

    expect(profile).toMatchObject({ playFabId: PLAYFAB_16, name: 'SirKnight', steamId: STEAM_1 });
  });

  it('reports "not found" when the profile is rejected and account info has no such player', async () => {
    const playFab = createFakeMordhauPlayFab([], { allowedConstraints: {} });
    const service = new PlayFabService({ playFabCustomId: 'bot-custom-id', fetch: playFab.fetch });

    await expect(service.lookupByPlayFabId(PLAYFAB_16)).resolves.toBeNull();
    expect(playFab.endpoints).toContain('/Client/GetAccountInfo');
  });

  it('fails, rather than reporting "not found", when a rejected profile leaves no name', async () => {
    const playFab = createFakeMordhauPlayFab([{ playFabId: PLAYFAB_16, displayName: '' }], {
      allowedConstraints: {},
    });
    const service = new PlayFabService({ playFabCustomId: 'bot-custom-id', fetch: playFab.fetch });

    const lookup = service.lookupByPlayFabId(PLAYFAB_16);

    await expect(lookup).rejects.toBeInstanceOf(PlayFabApiError);
    await expect(lookup).rejects.toMatchObject({ errorCode: 1303 });
  });
});
