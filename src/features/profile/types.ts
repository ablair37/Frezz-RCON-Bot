/** Read-only data for `/profile`. Each section is loaded on its own so one failure stays local. */

export interface ProfileIdentity {
  name?: string;
  previousNames: string[];
  steamId?: string;
}

export interface ProfileLink {
  discordId: string;
  discordUsername?: string;
}

export interface ProfilePunishment {
  date: Date;
  type: string;
  serverId: string;
  serverName?: string;
  adminName: string;
  reason?: string;
  durationMinutes?: number;
}

export const PROFILE_PUNISHMENT_GROUPS = ['ban', 'kick', 'mute', 'global'] as const;
export type ProfilePunishmentGroup = (typeof PROFILE_PUNISHMENT_GROUPS)[number];

export interface ProfilePunishments {
  counts: Record<ProfilePunishmentGroup, number>;
  latest: ProfilePunishment[];
  /** Names the player's punishment records were stored under, newest first. */
  recordedNames: string[];
}

export interface ProfileWarn {
  date: Date;
  serverId: string;
  reason?: string;
  adminName?: string;
  count: number;
  active: boolean;
}

export interface ProfileWarns {
  active: number;
  expired: number;
  latest: ProfileWarn[];
}

export interface ProfileInfraction {
  date: Date;
  serverId: string;
  source: string;
  matchedWords: string[];
  actionTaken?: string;
}

export interface ProfileAutomod {
  total: number;
  latest: ProfileInfraction[];
}

export interface ProfilePlaytime {
  /** Only admin sessions are tracked today; ordinary players have no playtime rows. */
  scope: 'admins-only';
  totalSeconds: number;
  recentSeconds: number;
  recentDays: number;
}

export type AltSharedField = 'Steam ID' | 'PlayFab ID' | 'Discord account';

export interface ProfileAlt {
  sharedField: AltSharedField;
  playFabId?: string;
  steamId?: string;
  name?: string;
}

export interface AltSubject {
  playFabId: string;
  steamId?: string;
  discordId?: string;
}

/** The services `/profile` reads through. Never queries another feature's tables directly. */
export interface ProfileSources {
  /** Resolves a SteamID64 to a PlayFab ID, or null when no account is linked. */
  resolveSteamId(steamId: string): Promise<string | null>;
  identity(playFabId: string): Promise<ProfileIdentity | null>;
  link(playFabId: string): Promise<ProfileLink | null>;
  punishments(playFabId: string, limit: number): Promise<ProfilePunishments>;
  warns(playFabId: string, now: Date, limit: number): Promise<ProfileWarns>;
  automod(playFabId: string, limit: number): Promise<ProfileAutomod>;
  playtime(playFabId: string, now: Date): Promise<ProfilePlaytime>;
  alts(subject: AltSubject): Promise<ProfileAlt[]>;
}
