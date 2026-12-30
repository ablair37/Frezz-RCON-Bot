/**
 * A fake PlayFab for Mordhau's title as a client (`PLAYFAB_CUSTOM_ID`) session sees it.
 * `GetPlayerProfile` enforces the title's client profile settings: asking for any field the
 * title does not allow rejects the whole request, with the error PlayFab returned live (#206).
 */

/** Profile fields Mordhau's title lets a client session request. */
export const MORDHAU_CLIENT_ALLOWED_CONSTRAINTS: Readonly<Record<string, true>> = {
  ShowDisplayName: true,
  ShowCreated: true,
  ShowBannedUntil: true,
};

/** PlayFab's message from the live run, with the fields the issue elided as false spelled out. */
export const MORDHAU_VIEW_CONSTRAINTS_MESSAGE =
  'Invalid view constraints. Currently the title has these constraint settings: ' +
  '{"ShowDisplayName":true,"ShowCreated":true,"ShowOrigination":false,"ShowLastLogin":false,' +
  '"ShowBannedUntil":true,"ShowStatistics":false,"ShowCampaignAttributions":false,' +
  '"ShowPushNotificationRegistrations":false,"ShowLinkedAccounts":false,"ShowContactEmailAddresses":false,' +
  '"ShowTotalValueToDateInUsd":false,"ShowValuesToDate":false,"ShowTags":false,"ShowLocations":false,' +
  '"ShowAvatarUrl":false,"ShowMemberships":false,"ShowExperimentVariants":false}';

export interface FakeMordhauPlayer {
  playFabId: string;
  displayName: string;
  steamId?: string;
  teamfightMmr?: number;
}

export interface FakeMordhauPlayFabOptions {
  /** Profile fields the title allows; defaults to Mordhau's client settings. */
  allowedConstraints?: Readonly<Record<string, true>>;
}

export interface FakeMordhauPlayFab {
  fetch: typeof globalThis.fetch;
  /** `ProfileConstraints` of every GetPlayerProfile request, in order. */
  profileConstraints: Record<string, unknown>[];
  /** Endpoint paths requested, in order (e.g. `/Client/GetPlayerProfile`). */
  endpoints: string[];
}

function ok(data: unknown): Response {
  return new Response(JSON.stringify({ code: 200, status: 'OK', data }), {
    headers: { 'Content-Type': 'application/json' },
  });
}

/** A PlayFab error envelope, shaped as PlayFab returns it. */
function playFabError(errorCode: number, name: string, message: string): Response {
  return new Response(
    JSON.stringify({ code: 400, status: name, error: name, errorCode, errorMessage: message }),
    { status: 400, headers: { 'Content-Type': 'application/json' } },
  );
}

/**
 * Client-mode fake: login, GetPlayerProfile (constraint-checked), GetAccountInfo (title display
 * name but no Steam info, as for another player's account), GetPlayFabIDsFromSteamIDs and
 * statistics.
 */
export function createFakeMordhauPlayFab(
  players: readonly FakeMordhauPlayer[],
  options: FakeMordhauPlayFabOptions = {},
): FakeMordhauPlayFab {
  const allowed = options.allowedConstraints ?? MORDHAU_CLIENT_ALLOWED_CONSTRAINTS;
  const byPlayFabId = new Map(players.map((p) => [p.playFabId.toUpperCase(), p]));
  const profileConstraints: Record<string, unknown>[] = [];
  const endpoints: string[] = [];

  const fetch: typeof globalThis.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const endpoint = new URL(url).pathname;
    endpoints.push(endpoint);
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<
      string,
      unknown
    >;
    const player =
      typeof body.PlayFabId === 'string'
        ? byPlayFabId.get(body.PlayFabId.toUpperCase())
        : undefined;
    const notFound = () => playFabError(1001, 'AccountNotFound', 'User not found');

    switch (endpoint) {
      case '/Client/LoginWithCustomID':
        return Promise.resolve(ok({ SessionTicket: 'fake-ticket' }));
      case '/Client/GetPlayerProfile': {
        const constraints = (body.ProfileConstraints ?? {}) as Record<string, unknown>;
        profileConstraints.push(constraints);
        const disallowed = Object.entries(constraints).some(
          ([key, value]) => value === true && allowed[key] !== true,
        );
        if (disallowed) {
          return Promise.resolve(
            playFabError(
              1303,
              'RequestViewConstraintParamsNotAllowed',
              MORDHAU_VIEW_CONSTRAINTS_MESSAGE,
            ),
          );
        }
        if (!player) return Promise.resolve(notFound());
        return Promise.resolve(
          ok({
            PlayerProfile: {
              PlayerId: player.playFabId,
              ...(constraints.ShowDisplayName === true ? { DisplayName: player.displayName } : {}),
            },
          }),
        );
      }
      case '/Client/GetAccountInfo':
        if (!player) return Promise.resolve(notFound());
        return Promise.resolve(
          ok({
            AccountInfo: {
              PlayFabId: player.playFabId,
              TitleInfo: { DisplayName: player.displayName },
            },
          }),
        );
      case '/Client/GetPlayFabIDsFromSteamIDs': {
        const steamIds = Array.isArray(body.SteamStringIDs)
          ? (body.SteamStringIDs as string[])
          : [];
        return Promise.resolve(
          ok({
            Data: steamIds.map((steamId) => {
              const match = players.find((p) => p.steamId === steamId);
              return match
                ? { SteamStringId: steamId, PlayFabId: match.playFabId }
                : { SteamStringId: steamId };
            }),
          }),
        );
      }
      case '/Client/GetPlayerCombinedInfo':
        if (!player) return Promise.resolve(notFound());
        return Promise.resolve(
          ok({
            InfoResultPayload: {
              PlayerStatistics:
                player.teamfightMmr === undefined
                  ? []
                  : [{ StatisticName: 'TeamfightRank', Value: player.teamfightMmr }],
            },
          }),
        );
      default:
        return Promise.reject(new Error(`Unexpected PlayFab request: ${url}`));
    }
  };

  return { fetch, profileConstraints, endpoints };
}
