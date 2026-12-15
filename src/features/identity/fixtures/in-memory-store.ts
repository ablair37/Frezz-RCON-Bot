import type { LinkCode, LinkSource, PlayerLink } from '../../../db/index.js';
import type { PlayerLinkStore } from '../link-service.js';

function duplicateKeyError(message = 'E11000 duplicate key error'): Error & { code: number } {
  const err = new Error(message) as Error & { code: number };
  err.code = 11000;
  return err;
}

/**
 * Deterministic in-memory implementation of {@link PlayerLinkStore} with unique index checks
 * and atomic single-use code consumption semantics mirroring MongoDB.
 */
export interface InMemoryPlayerLinkStore extends PlayerLinkStore {
  links: Map<string, PlayerLink>;
  codes: Map<string, LinkCode>;
}

export function createInMemoryPlayerLinkStore(): InMemoryPlayerLinkStore {
  const links = new Map<string, PlayerLink>(); // keyed by playFabId
  const codes = new Map<string, LinkCode>(); // keyed by code

  return {
    links,
    codes,

    deleteUnusedCodesForPlayFab(playFabId: string): Promise<number> {
      let deleted = 0;
      for (const [key, doc] of codes.entries()) {
        if (doc.playFabId === playFabId && doc.consumedAt === undefined) {
          codes.delete(key);
          deleted += 1;
        }
      }
      return Promise.resolve(deleted);
    },

    insertCode(doc: LinkCode): Promise<LinkCode> {
      if (codes.has(doc.code)) {
        return Promise.reject(duplicateKeyError(`Duplicate code ${doc.code}`));
      }
      const copy: LinkCode = { ...doc };
      codes.set(copy.code, copy);
      return Promise.resolve({ ...copy });
    },

    consumeCodeAtomically(code: string, now: Date): Promise<LinkCode | null> {
      const existing = codes.get(code);
      if (!existing) return Promise.resolve(null);
      if (existing.consumedAt !== undefined) return Promise.resolve(null);
      if (existing.expiresAt.getTime() <= now.getTime()) return Promise.resolve(null);
      existing.consumedAt = new Date(now.getTime());
      return Promise.resolve({ ...existing });
    },

    unconsumeCode(code: string, consumedAt: Date): Promise<void> {
      const existing = codes.get(code);
      if (existing && existing.consumedAt?.getTime() === consumedAt.getTime()) {
        delete existing.consumedAt;
      }
      return Promise.resolve();
    },

    findCode(code: string): Promise<LinkCode | null> {
      const existing = codes.get(code);
      return Promise.resolve(existing ? { ...existing } : null);
    },

    findLinkByPlayFab(playFabId: string): Promise<PlayerLink | null> {
      const existing = links.get(playFabId);
      return Promise.resolve(existing ? { ...existing } : null);
    },

    findLinkByDiscord(discordId: string): Promise<PlayerLink | null> {
      for (const link of links.values()) {
        if (link.discordId === discordId) return Promise.resolve({ ...link });
      }
      return Promise.resolve(null);
    },

    findLinksByDiscordUsernameKey(usernameKey: string): Promise<PlayerLink[]> {
      const matched = [...links.values()]
        .filter((link) => link.discordUsernameKey === usernameKey)
        .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
        .map((link) => ({ ...link }));
      return Promise.resolve(matched);
    },

    listLinks(limit?: number): Promise<PlayerLink[]> {
      const sorted = [...links.values()]
        .sort((a, b) => b.linkedAt.getTime() - a.linkedAt.getTime())
        .map((link) => ({ ...link }));
      return Promise.resolve(limit !== undefined && limit > 0 ? sorted.slice(0, limit) : sorted);
    },

    upsertLink(input: {
      playFabId: string;
      discordId: string;
      discordUsername?: string;
      discordUsernameKey?: string;
      linkedBy: LinkSource;
      linkedByDiscordId?: string;
      now: Date;
    }): Promise<{ link: PlayerLink; created: boolean }> {
      const existingByPlayFab = links.get(input.playFabId);
      for (const other of links.values()) {
        if (other.discordId === input.discordId && other.playFabId !== input.playFabId) {
          return Promise.reject(duplicateKeyError(`Duplicate discordId ${input.discordId}`));
        }
      }
      if (existingByPlayFab && existingByPlayFab.discordId !== input.discordId) {
        return Promise.reject(duplicateKeyError(`Duplicate playFabId ${input.playFabId}`));
      }

      if (existingByPlayFab) {
        const updated: PlayerLink = {
          ...existingByPlayFab,
          linkedBy: input.linkedBy,
          updatedAt: input.now,
        };
        if (input.discordUsername !== undefined && input.discordUsernameKey !== undefined) {
          updated.discordUsername = input.discordUsername;
          updated.discordUsernameKey = input.discordUsernameKey;
        }
        if (input.linkedByDiscordId !== undefined) {
          updated.linkedByDiscordId = input.linkedByDiscordId;
        } else if (input.linkedBy === 'self-verify') {
          delete updated.linkedByDiscordId;
        }
        links.set(input.playFabId, updated);
        return Promise.resolve({ link: { ...updated }, created: false });
      }

      const created: PlayerLink = {
        playFabId: input.playFabId,
        discordId: input.discordId,
        ...(input.discordUsername !== undefined ? { discordUsername: input.discordUsername } : {}),
        ...(input.discordUsernameKey !== undefined
          ? { discordUsernameKey: input.discordUsernameKey }
          : {}),
        linkedBy: input.linkedBy,
        ...(input.linkedByDiscordId !== undefined
          ? { linkedByDiscordId: input.linkedByDiscordId }
          : {}),
        linkedAt: input.now,
        updatedAt: input.now,
      };
      links.set(input.playFabId, created);
      return Promise.resolve({ link: { ...created }, created: true });
    },

    deleteLinkByPlayFab(playFabId: string): Promise<PlayerLink | null> {
      const existing = links.get(playFabId);
      if (!existing) return Promise.resolve(null);
      links.delete(playFabId);
      return Promise.resolve({ ...existing });
    },

    deleteLinkByDiscord(discordId: string): Promise<PlayerLink | null> {
      for (const [playFabId, link] of links.entries()) {
        if (link.discordId === discordId) {
          links.delete(playFabId);
          return Promise.resolve({ ...link });
        }
      }
      return Promise.resolve(null);
    },

    updateDiscordUsername(
      discordId: string,
      discordUsername: string,
      discordUsernameKey: string,
      now: Date,
    ): Promise<PlayerLink | null> {
      for (const link of links.values()) {
        if (link.discordId === discordId) {
          link.discordUsername = discordUsername;
          link.discordUsernameKey = discordUsernameKey;
          link.updatedAt = now;
          return Promise.resolve({ ...link });
        }
      }
      return Promise.resolve(null);
    },
  };
}
