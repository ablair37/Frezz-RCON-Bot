import { AsyncLocalStorage } from 'node:async_hooks';
import type { LinkCode, LinkSource, PlayerLink } from '../../../db/index.js';
import type { PlayerLinkStore } from '../link-service.js';

function duplicateKeyError(message = 'E11000 duplicate key error'): Error & { code: number } {
  const err = new Error(message) as Error & { code: number };
  err.code = 11000;
  return err;
}

function cloneLink(link: PlayerLink): PlayerLink {
  return {
    ...link,
    linkedAt: new Date(link.linkedAt.getTime()),
    updatedAt: new Date(link.updatedAt.getTime()),
  };
}

function cloneCode(code: LinkCode): LinkCode {
  const clone: LinkCode = {
    ...code,
    createdAt: new Date(code.createdAt.getTime()),
    expiresAt: new Date(code.expiresAt.getTime()),
  };
  if (code.consumedAt !== undefined) {
    clone.consumedAt = new Date(code.consumedAt.getTime());
  }
  return clone;
}

export type InMemoryPlayerLinkStoreOperation =
  | 'deleteUnusedCodesForPlayFab'
  | 'insertCode'
  | 'consumeCodeAtomically'
  | 'unconsumeCode'
  | 'findCode'
  | 'findLinkByPlayFab'
  | 'findLinkByDiscord'
  | 'findLinksByDiscordUsernameKey'
  | 'listLinks'
  | 'upsertLink'
  | 'deleteLinkByPlayFab'
  | 'deleteLinkByDiscord'
  | 'deleteExactLink'
  | 'updateDiscordUsername';

interface FailureRule {
  remainingCalls: number;
  error: Error;
}

/**
 * Deterministic in-memory implementation of {@link PlayerLinkStore} with unique index checks,
 * serializable transactions with rollback, and injectable operation failures.
 */
export interface InMemoryPlayerLinkStore extends PlayerLinkStore {
  links: Map<string, PlayerLink>;
  codes: Map<string, LinkCode>;
  /** Fails the next call to `operation`. */
  failNext(operation: InMemoryPlayerLinkStoreOperation, error?: Error): void;
  /** Allows `successesBeforeFailure` calls to succeed, then fails the following call. */
  failAfter(
    operation: InMemoryPlayerLinkStoreOperation,
    successesBeforeFailure: number,
    error?: Error,
  ): void;
}

export function createInMemoryPlayerLinkStore(): InMemoryPlayerLinkStore {
  const links = new Map<string, PlayerLink>(); // keyed by playFabId
  const codes = new Map<string, LinkCode>(); // keyed by code
  const transactionContext = new AsyncLocalStorage<true>();
  const failures = new Map<InMemoryPlayerLinkStoreOperation, FailureRule[]>();
  let lockTail: Promise<void> = Promise.resolve();

  const inTransactionContext = (): boolean => transactionContext.getStore() === true;

  const runExclusive = <T>(operation: () => Promise<T> | T): Promise<T> => {
    if (inTransactionContext()) {
      return Promise.resolve().then(operation);
    }
    const result = lockTail.then(operation, operation);
    lockTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  const invoke = <T>(operation: InMemoryPlayerLinkStoreOperation, action: () => T): Promise<T> =>
    runExclusive(() => {
      const queue = failures.get(operation);
      const rule = queue?.[0];
      if (queue && rule) {
        if (rule.remainingCalls > 0) {
          rule.remainingCalls -= 1;
        } else {
          queue.shift();
          if (queue.length === 0) failures.delete(operation);
          throw rule.error;
        }
      }
      return action();
    });

  const snapshotLinks = (): Map<string, PlayerLink> => {
    const copy = new Map<string, PlayerLink>();
    for (const [key, link] of links) copy.set(key, cloneLink(link));
    return copy;
  };

  const snapshotCodes = (): Map<string, LinkCode> => {
    const copy = new Map<string, LinkCode>();
    for (const [key, code] of codes) copy.set(key, cloneCode(code));
    return copy;
  };

  const restoreLinks = (snapshot: Map<string, PlayerLink>): void => {
    links.clear();
    for (const [key, link] of snapshot) links.set(key, link);
  };

  const restoreCodes = (snapshot: Map<string, LinkCode>): void => {
    codes.clear();
    for (const [key, code] of snapshot) codes.set(key, code);
  };

  const store: InMemoryPlayerLinkStore = {
    links,
    codes,

    get inTransaction() {
      return inTransactionContext();
    },

    failNext(operation: InMemoryPlayerLinkStoreOperation, error?: Error): void {
      this.failAfter(operation, 0, error);
    },

    failAfter(
      operation: InMemoryPlayerLinkStoreOperation,
      successesBeforeFailure: number,
      error?: Error,
    ): void {
      const queue = failures.get(operation) ?? [];
      queue.push({
        remainingCalls: successesBeforeFailure,
        error: error ?? new Error(`Injected failure: ${operation}`),
      });
      failures.set(operation, queue);
    },

    runInTransaction<T>(operation: (store: PlayerLinkStore) => Promise<T>): Promise<T> {
      return runExclusive(async () => {
        if (inTransactionContext()) {
          throw new Error('Nested PlayerLinkStore transactions are not supported');
        }
        const savedLinks = snapshotLinks();
        const savedCodes = snapshotCodes();
        try {
          return await transactionContext.run(true, () => operation(store));
        } catch (error) {
          restoreLinks(savedLinks);
          restoreCodes(savedCodes);
          throw error;
        }
      });
    },

    deleteUnusedCodesForPlayFab(playFabId: string): Promise<number> {
      return invoke('deleteUnusedCodesForPlayFab', () => {
        let deleted = 0;
        for (const [key, doc] of codes.entries()) {
          if (doc.playFabId === playFabId && doc.consumedAt === undefined) {
            codes.delete(key);
            deleted += 1;
          }
        }
        return deleted;
      });
    },

    insertCode(doc: LinkCode): Promise<LinkCode> {
      return invoke('insertCode', () => {
        if (codes.has(doc.code)) {
          throw duplicateKeyError(`Duplicate code ${doc.code}`);
        }
        const copy: LinkCode = { ...doc };
        codes.set(copy.code, copy);
        return cloneCode(copy);
      });
    },

    consumeCodeAtomically(code: string, now: Date): Promise<LinkCode | null> {
      return invoke('consumeCodeAtomically', () => {
        const existing = codes.get(code);
        if (!existing) return null;
        if (existing.consumedAt !== undefined) return null;
        if (existing.expiresAt.getTime() <= now.getTime()) return null;
        existing.consumedAt = new Date(now.getTime());
        return cloneCode(existing);
      });
    },

    unconsumeCode(code: string, consumedAt: Date): Promise<void> {
      return invoke('unconsumeCode', () => {
        const existing = codes.get(code);
        if (existing && existing.consumedAt?.getTime() === consumedAt.getTime()) {
          delete existing.consumedAt;
        }
      });
    },

    findCode(code: string): Promise<LinkCode | null> {
      return invoke('findCode', () => {
        const existing = codes.get(code);
        return existing ? cloneCode(existing) : null;
      });
    },

    findLinkByPlayFab(playFabId: string): Promise<PlayerLink | null> {
      return invoke('findLinkByPlayFab', () => {
        const existing = links.get(playFabId);
        return existing ? cloneLink(existing) : null;
      });
    },

    findLinkByDiscord(discordId: string): Promise<PlayerLink | null> {
      return invoke('findLinkByDiscord', () => {
        for (const link of links.values()) {
          if (link.discordId === discordId) return cloneLink(link);
        }
        return null;
      });
    },

    findLinksByDiscordUsernameKey(usernameKey: string): Promise<PlayerLink[]> {
      return invoke('findLinksByDiscordUsernameKey', () =>
        [...links.values()]
          .filter((link) => link.discordUsernameKey === usernameKey)
          .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
          .map(cloneLink),
      );
    },

    listLinks(limit?: number): Promise<PlayerLink[]> {
      return invoke('listLinks', () => {
        const sorted = [...links.values()]
          .sort((a, b) => b.linkedAt.getTime() - a.linkedAt.getTime())
          .map(cloneLink);
        return limit !== undefined && limit > 0 ? sorted.slice(0, limit) : sorted;
      });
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
      return invoke('upsertLink', () => {
        const existingByPlayFab = links.get(input.playFabId);
        for (const other of links.values()) {
          if (other.discordId === input.discordId && other.playFabId !== input.playFabId) {
            throw duplicateKeyError(`Duplicate discordId ${input.discordId}`);
          }
        }
        if (existingByPlayFab && existingByPlayFab.discordId !== input.discordId) {
          throw duplicateKeyError(`Duplicate playFabId ${input.playFabId}`);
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
          return { link: cloneLink(updated), created: false };
        }

        const created: PlayerLink = {
          playFabId: input.playFabId,
          discordId: input.discordId,
          ...(input.discordUsername !== undefined
            ? { discordUsername: input.discordUsername }
            : {}),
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
        return { link: cloneLink(created), created: true };
      });
    },

    deleteLinkByPlayFab(playFabId: string): Promise<PlayerLink | null> {
      return invoke('deleteLinkByPlayFab', () => {
        const existing = links.get(playFabId);
        if (!existing) return null;
        links.delete(playFabId);
        return cloneLink(existing);
      });
    },

    deleteLinkByDiscord(discordId: string): Promise<PlayerLink | null> {
      return invoke('deleteLinkByDiscord', () => {
        for (const [playFabId, link] of links.entries()) {
          if (link.discordId === discordId) {
            links.delete(playFabId);
            return cloneLink(link);
          }
        }
        return null;
      });
    },

    deleteExactLink(playFabId: string, discordId: string): Promise<PlayerLink | null> {
      return invoke('deleteExactLink', () => {
        const existing = links.get(playFabId);
        if (!existing || existing.discordId !== discordId) return null;
        links.delete(playFabId);
        return cloneLink(existing);
      });
    },

    updateDiscordUsername(
      discordId: string,
      discordUsername: string,
      discordUsernameKey: string,
      now: Date,
    ): Promise<PlayerLink | null> {
      return invoke('updateDiscordUsername', () => {
        for (const link of links.values()) {
          if (link.discordId === discordId) {
            link.discordUsername = discordUsername;
            link.discordUsernameKey = discordUsernameKey;
            link.updatedAt = now;
            return cloneLink(link);
          }
        }
        return null;
      });
    },
  };

  return store;
}
