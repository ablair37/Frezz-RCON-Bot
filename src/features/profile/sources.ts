import type { AppConfig } from '../../config/index.js';
import { PlayerCacheModel, type PunishmentType } from '../../db/index.js';
import { createPlayFabService, type PlayFabService } from '../../services/index.js';
import { aggregatePlaytime, createMongoAdminActivityStore } from '../admins/index.js';
import type { AdminActivityStore } from '../admins/types.js';
import { MongoInfractionStore } from '../automod/store.js';
import { defaultPlayerLinkService, type PlayerLinkService } from '../identity/index.js';
import { MongoModerationStore } from '../moderation/index.js';
import type { ModerationStore } from '../moderation/types.js';
import { MongoWarnStore } from '../warns/store.js';
import {
  PROFILE_PUNISHMENT_GROUPS,
  type ProfileAlt,
  type ProfilePunishmentGroup,
  type ProfileSources,
} from './types.js';

const GROUP_TYPES: Record<ProfilePunishmentGroup, PunishmentType[]> = {
  ban: ['ban'],
  kick: ['kick'],
  mute: ['mute'],
  global: ['globalban', 'globalmute'],
};
const RECENT_DAYS = 30;
/** Earliest UTC day key for an all-time playtime total. */
const ALL_TIME_FROM = '2000-01-01';
/** Punishment rows scanned for other Steam IDs stored against the same PlayFab ID. */
const ALT_SCAN_LIMIT = 50;

export interface ProfileSourceDeps {
  playfab: Pick<PlayFabService, 'lookupByPlayFabId' | 'resolveSteamId' | 'findCachedBySteamId'>;
  links: Pick<PlayerLinkService, 'findByPlayFab' | 'findByDiscord'>;
  moderation: Pick<ModerationStore, 'queryPunishments'>;
  warns: Pick<MongoWarnStore, 'summarizeForPlayer'>;
  infractions: Pick<MongoInfractionStore, 'summarizeForPlayer'>;
  activity: Pick<AdminActivityStore, 'findActivityForPlayer'>;
}

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** Builds `/profile` sources on top of the owning features' services and stores. */
export function createProfileSources(deps: ProfileSourceDeps): ProfileSources {
  return {
    resolveSteamId: (steamId) => deps.playfab.resolveSteamId(steamId),
    async identity(playFabId) {
      const profile = await deps.playfab.lookupByPlayFabId(playFabId);
      if (!profile) return null;
      return {
        name: profile.name,
        previousNames: profile.previousNames,
        ...(profile.steamId ? { steamId: profile.steamId } : {}),
      };
    },
    async link(playFabId) {
      const link = await deps.links.findByPlayFab(playFabId);
      return link
        ? {
            discordId: link.discordId,
            ...(link.discordUsername ? { discordUsername: link.discordUsername } : {}),
          }
        : null;
    },
    async punishments(playFabId, limit) {
      const totals = await Promise.all(
        PROFILE_PUNISHMENT_GROUPS.map(async (group) => {
          const counts = await Promise.all(
            GROUP_TYPES[group].map(
              async (type) =>
                (
                  await deps.moderation.queryPunishments({
                    playerId: playFabId,
                    type,
                    limit: 1,
                    offset: 0,
                  })
                ).total,
            ),
          );
          return [group, counts.reduce((sum, n) => sum + n, 0)] as const;
        }),
      );
      const latest = await deps.moderation.queryPunishments({
        playerId: playFabId,
        limit,
        offset: 0,
      });
      const names = latest.items
        .map((item) => item.playerName?.trim())
        .filter((name): name is string => Boolean(name));
      return {
        counts: Object.fromEntries(totals) as Record<ProfilePunishmentGroup, number>,
        latest: latest.items.map((item) => ({
          date: item.date,
          type: item.type,
          serverId: item.serverId,
          ...(item.serverName ? { serverName: item.serverName } : {}),
          adminName: item.admin.name,
          ...(item.reason ? { reason: item.reason } : {}),
          ...(item.durationMinutes !== undefined ? { durationMinutes: item.durationMinutes } : {}),
        })),
        recordedNames: [...new Set(names)],
      };
    },
    async warns(playFabId, now, limit) {
      const summary = await deps.warns.summarizeForPlayer(playFabId, now, limit);
      return {
        active: summary.active,
        expired: summary.expired,
        latest: summary.latest.map((warn) => ({
          date: warn.createdAt,
          serverId: warn.serverId,
          ...(warn.reason ? { reason: warn.reason } : {}),
          ...(warn.admin?.name ? { adminName: warn.admin.name } : {}),
          count: warn.count,
          active: warn.expiresAt > now,
        })),
      };
    },
    async automod(playFabId, limit) {
      const summary = await deps.infractions.summarizeForPlayer(playFabId, limit);
      return {
        total: summary.total,
        latest: summary.latest.map((row) => ({
          date: row.createdAt,
          serverId: row.serverId,
          source: row.source,
          matchedWords: row.matchedWords,
          ...(row.actionTaken ? { actionTaken: row.actionTaken } : {}),
        })),
      };
    },
    async playtime(playFabId, now) {
      if (!deps.activity.findActivityForPlayer) throw new Error('Playtime lookup unavailable');
      const rows = await deps.activity.findActivityForPlayer(playFabId);
      const today = utcDay(now);
      const since = utcDay(new Date(now.getTime() - (RECENT_DAYS - 1) * 86_400_000));
      // Reuse the admin feature's rules: open sessions count up to now, capped at their UTC day.
      const total = aggregatePlaytime(rows, { fromDate: ALL_TIME_FROM, toDate: today, now });
      const recent = aggregatePlaytime(rows, { fromDate: since, toDate: today, now });
      return {
        scope: 'admins-only',
        totalSeconds: total.totalSeconds,
        recentSeconds: recent.totalSeconds,
        recentDays: RECENT_DAYS,
      };
    },
    async alts(subject) {
      const found = new Map<string, ProfileAlt>();
      const add = (alt: ProfileAlt) => {
        const key = `${alt.sharedField}:${alt.playFabId ?? ''}:${alt.steamId ?? ''}`;
        if (!found.has(key)) found.set(key, alt);
      };
      const [bySteam, records, byDiscord] = await Promise.all([
        subject.steamId ? deps.playfab.findCachedBySteamId(subject.steamId) : [],
        deps.moderation.queryPunishments({
          playerId: subject.playFabId,
          limit: ALT_SCAN_LIMIT,
          offset: 0,
        }),
        subject.discordId ? deps.links.findByDiscord(subject.discordId) : null,
      ]);
      for (const profile of bySteam)
        if (profile.playFabId !== subject.playFabId)
          add({
            sharedField: 'Steam ID',
            playFabId: profile.playFabId,
            steamId: profile.steamId,
            name: profile.name,
          });
      const recordSteamIds = new Set<string>();
      for (const record of records.items)
        for (const platform of record.platformIds)
          if (platform.platform === 'steam') recordSteamIds.add(platform.id);
      // Without the player's own Steam ID, one Steam ID on record is most likely theirs, so it
      // is no evidence of a second account; several distinct ones are.
      if (subject.steamId) recordSteamIds.delete(subject.steamId);
      else if (recordSteamIds.size < 2) recordSteamIds.clear();
      for (const steamId of recordSteamIds) add({ sharedField: 'PlayFab ID', steamId });
      if (byDiscord && byDiscord.playFabId !== subject.playFabId)
        add({ sharedField: 'Discord account', playFabId: byDiscord.playFabId });
      return [...found.values()];
    },
  };
}

let cached: { config: AppConfig; sources: ProfileSources } | undefined;

/** Default sources from config; built on first use, so importing this does no I/O. */
export function defaultProfileSources(config: AppConfig): ProfileSources {
  if (cached?.config === config) return cached.sources;
  const sources = createProfileSources({
    playfab: createPlayFabService({
      playFabCustomId: config.env.PLAYFAB_CUSTOM_ID,
      steamApiKey: config.env.STEAM_API_KEY,
      cacheModel: PlayerCacheModel,
    }),
    links: defaultPlayerLinkService,
    moderation: new MongoModerationStore(),
    warns: new MongoWarnStore(),
    infractions: new MongoInfractionStore(),
    activity: createMongoAdminActivityStore(),
  });
  cached = { config, sources };
  return sources;
}
