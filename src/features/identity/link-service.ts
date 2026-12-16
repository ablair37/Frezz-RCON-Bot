import { randomBytes } from 'node:crypto';
import mongoose, { type ClientSession } from 'mongoose';
import {
  DISCORD_ID_ERROR,
  LinkCodeModel,
  PLAYFAB_ID_ERROR,
  PlayerLinkModel,
  isValidDiscordId,
  isValidPlayFabId,
  normalizeDiscordUsernameKey,
  normalizeLinkCode,
  normalizePlayFabId,
  type LinkCode,
  type LinkSource,
  type PlayerLink,
} from '../../db/index.js';

/** Default lifetime for a self-service verification code (10 minutes). */
export const DEFAULT_LINK_CODE_TTL_MS = 10 * 60 * 1000;
/** Minimum allowed TTL (30 seconds). */
export const MIN_LINK_CODE_TTL_MS = 30 * 1000;
/** Maximum allowed TTL (60 minutes). */
export const MAX_LINK_CODE_TTL_MS = 60 * 60 * 1000;

/**
 * Unambiguous human-typable Crockford-style base32 alphabet (32 distinct symbols: omits I, L, O, U
 * to avoid transcription errors from Mordhau in-game chat to Discord). 5 bits per character;
 * 8 characters = 40 bits of entropy (~1.1 trillion possibilities), formatted as `XXXX-XXXX`.
 */
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_GROUP_LENGTH = 4;
const CODE_GROUPS = 2;
const MAX_CODE_COLLISION_RETRIES = 5;
const MAX_LINK_TRANSACTION_ATTEMPTS = 5;

export type LinkServiceErrorCode =
  | 'INVALID_PLAYFAB_ID'
  | 'INVALID_DISCORD_ID'
  | 'INVALID_CODE'
  | 'CODE_NOT_FOUND'
  | 'CODE_EXPIRED'
  | 'CODE_ALREADY_USED'
  | 'ALREADY_LINKED'
  | 'PLAYFAB_CONFLICT'
  | 'DISCORD_CONFLICT'
  | 'INVALID_TTL'
  | 'CODE_GENERATION_FAILED';

export class LinkServiceError extends Error {
  readonly code: LinkServiceErrorCode;

  constructor(code: LinkServiceErrorCode, message: string) {
    super(message);
    this.name = 'LinkServiceError';
    this.code = code;
  }
}

export interface CreateVerificationCodeInput {
  playFabId: string;
  playerName?: string;
  serverId?: string;
  ttlMs?: number;
}

export interface CreateVerificationCodeResult {
  code: string;
  playFabId: string;
  playerName?: string;
  serverId?: string;
  createdAt: Date;
  expiresAt: Date;
  ttlMs: number;
}

export interface RedeemVerificationCodeInput {
  code: string;
  discordId: string;
  discordUsername?: string;
}

export interface RedeemVerificationCodeResult {
  link: PlayerLink;
  created: boolean;
  code: string;
  playerName?: string;
  serverId?: string;
}

export interface BindAdminInput {
  playFabId: string;
  discordId: string;
  discordUsername?: string;
  linkedBy?: LinkSource;
  linkedByDiscordId?: string;
  force?: boolean;
  /**
   * Cancels the bind before it starts writing. The check runs inside each transaction attempt,
   * so an abort rolls that attempt back; once a write has begun the attempt runs to its commit.
   */
  signal?: AbortSignal;
}

export interface BindAdminResult {
  link: PlayerLink;
  created: boolean;
  replacedLinks: PlayerLink[];
}

export interface UnlinkResult {
  unlinked: boolean;
  link?: PlayerLink;
}

export interface ListLinksOptions {
  limit?: number;
}

/**
 * Storage contract used by {@link PlayerLinkService}.
 * Defaults to Mongoose-backed {@link PlayerLinkModel} and {@link LinkCodeModel}, while remaining
 * cleanly mockable/injectable for unit tests without a live MongoDB server.
 */
export interface PlayerLinkStore {
  /** Mongo forbids parallel operations within a transaction's session. */
  inTransaction?: boolean;
  /** Runs a multi-step link update in one transaction; the callback may be retried. */
  runInTransaction?<T>(operation: (store: PlayerLinkStore) => Promise<T>): Promise<T>;
  deleteUnusedCodesForPlayFab(playFabId: string): Promise<number>;
  insertCode(doc: LinkCode): Promise<LinkCode>;
  /**
   * Atomically finds an unconsumed, non-expired code matching `code` and sets `consumedAt = now`.
   * Returns the updated document when consumed, or `null` if missing/expired/already used.
   */
  consumeCodeAtomically(code: string, now: Date): Promise<LinkCode | null>;
  /** Restores an unconsumed state when binding fails after consumption (e.g. conflict). */
  unconsumeCode(code: string, consumedAt: Date): Promise<void>;
  findCode(code: string): Promise<LinkCode | null>;

  findLinkByPlayFab(playFabId: string): Promise<PlayerLink | null>;
  findLinkByDiscord(discordId: string): Promise<PlayerLink | null>;
  findLinksByDiscordUsernameKey(usernameKey: string): Promise<PlayerLink[]>;
  listLinks(limit?: number): Promise<PlayerLink[]>;
  upsertLink(link: {
    playFabId: string;
    discordId: string;
    discordUsername?: string;
    discordUsernameKey?: string;
    linkedBy: LinkSource;
    linkedByDiscordId?: string;
    now: Date;
  }): Promise<{ link: PlayerLink; created: boolean }>;
  deleteLinkByPlayFab(playFabId: string): Promise<PlayerLink | null>;
  deleteLinkByDiscord(discordId: string): Promise<PlayerLink | null>;
  /** Deletes only the exact mapping if both IDs still match; returns null if it changed. */
  deleteExactLink(playFabId: string, discordId: string): Promise<PlayerLink | null>;
  updateDiscordUsername(
    discordId: string,
    discordUsername: string,
    discordUsernameKey: string,
    now: Date,
  ): Promise<PlayerLink | null>;
}

export interface PlayerLinkServiceOptions {
  store?: PlayerLinkStore;
  now?: () => Date;
  generateCode?: () => string;
  defaultTtlMs?: number;
}

function isDuplicateKeyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { code?: unknown; name?: unknown };
  return record.code === 11000;
}

class StaleLinkReplacementError extends Error {
  constructor() {
    super('Identity link changed during replacement');
    this.name = 'StaleLinkReplacementError';
  }
}

/**
 * Generates a cryptographically random, human-typable verification code (`XXXX-XXXX`).
 */
export function generateVerificationCode(): string {
  const totalChars = CODE_GROUP_LENGTH * CODE_GROUPS;
  // Unbiased selection: 32 is an exact divisor of 256 (each byte % 32 is uniform).
  const bytes = randomBytes(totalChars);
  let raw = '';
  for (let i = 0; i < totalChars; i += 1) {
    const byte = bytes[i]!;
    raw += CODE_ALPHABET[byte & 31]!;
  }
  return `${raw.slice(0, CODE_GROUP_LENGTH)}-${raw.slice(CODE_GROUP_LENGTH)}`;
}

function validateAndNormalizePlayFabId(playFabId: string): string {
  if (typeof playFabId !== 'string' || !isValidPlayFabId(playFabId)) {
    throw new LinkServiceError('INVALID_PLAYFAB_ID', PLAYFAB_ID_ERROR);
  }
  return normalizePlayFabId(playFabId);
}

function validateAndNormalizeDiscordId(discordId: string): string {
  if (typeof discordId !== 'string' || !isValidDiscordId(discordId)) {
    throw new LinkServiceError('INVALID_DISCORD_ID', DISCORD_ID_ERROR);
  }
  return discordId.trim();
}

function cleanOptionalText(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function toPlainPlayerLink(doc: PlayerLink): PlayerLink {
  const plain: PlayerLink = {
    playFabId: doc.playFabId,
    discordId: doc.discordId,
    linkedBy: doc.linkedBy,
    linkedAt: doc.linkedAt,
    updatedAt: doc.updatedAt,
  };
  if (doc.discordUsername !== undefined) plain.discordUsername = doc.discordUsername;
  if (doc.discordUsernameKey !== undefined) plain.discordUsernameKey = doc.discordUsernameKey;
  if (doc.linkedByDiscordId !== undefined) plain.linkedByDiscordId = doc.linkedByDiscordId;
  return plain;
}

function toPlainLinkCode(doc: LinkCode): LinkCode {
  const plain: LinkCode = {
    code: doc.code,
    playFabId: doc.playFabId,
    createdAt: doc.createdAt,
    expiresAt: doc.expiresAt,
  };
  if (doc.playerName !== undefined) plain.playerName = doc.playerName;
  if (doc.serverId !== undefined) plain.serverId = doc.serverId;
  if (doc.consumedAt !== undefined) plain.consumedAt = doc.consumedAt;
  return plain;
}

export function createMongoosePlayerLinkStore(session?: ClientSession): PlayerLinkStore {
  const sessionOptions = session ? { session } : {};
  const runInTransaction = <T>(operation: (store: PlayerLinkStore) => Promise<T>): Promise<T> =>
    mongoose.connection.transaction(
      (activeSession) => operation(createMongoosePlayerLinkStore(activeSession)),
      {
        readConcern: { level: 'snapshot' },
        writeConcern: { w: 'majority' },
        readPreference: 'primary',
      },
    );

  return {
    ...(session ? { inTransaction: true } : { runInTransaction }),

    async deleteUnusedCodesForPlayFab(playFabId: string): Promise<number> {
      const result = await LinkCodeModel.deleteMany(
        {
          playFabId,
          consumedAt: { $exists: false },
        },
        sessionOptions,
      );
      return result.deletedCount ?? 0;
    },

    async insertCode(doc: LinkCode): Promise<LinkCode> {
      const created = await LinkCodeModel.create([doc], sessionOptions);
      const first = created[0];
      if (!first) throw new Error('Failed to create LinkCode');
      return toPlainLinkCode(first.toObject());
    },

    async consumeCodeAtomically(code: string, now: Date): Promise<LinkCode | null> {
      const doc = await LinkCodeModel.findOneAndUpdate(
        {
          code,
          consumedAt: { $exists: false },
          expiresAt: { $gt: now },
        },
        { $set: { consumedAt: now } },
        { new: true, ...sessionOptions },
      ).lean<LinkCode | null>();
      return doc ? toPlainLinkCode(doc) : null;
    },

    async unconsumeCode(code: string, consumedAt: Date): Promise<void> {
      await LinkCodeModel.updateOne(
        { code, consumedAt },
        { $unset: { consumedAt: '' } },
        sessionOptions,
      );
    },

    async findCode(code: string): Promise<LinkCode | null> {
      const query = LinkCodeModel.findOne({ code });
      if (session) query.session(session);
      const doc = await query.lean<LinkCode | null>();
      return doc ? toPlainLinkCode(doc) : null;
    },

    async findLinkByPlayFab(playFabId: string): Promise<PlayerLink | null> {
      const query = PlayerLinkModel.findOne({ playFabId });
      if (session) query.session(session);
      const doc = await query.lean<PlayerLink | null>();
      return doc ? toPlainPlayerLink(doc) : null;
    },

    async findLinkByDiscord(discordId: string): Promise<PlayerLink | null> {
      const query = PlayerLinkModel.findOne({ discordId });
      if (session) query.session(session);
      const doc = await query.lean<PlayerLink | null>();
      return doc ? toPlainPlayerLink(doc) : null;
    },

    async findLinksByDiscordUsernameKey(usernameKey: string): Promise<PlayerLink[]> {
      const query = PlayerLinkModel.find({ discordUsernameKey: usernameKey }).sort({
        updatedAt: -1,
      });
      if (session) query.session(session);
      const docs = await query.lean<PlayerLink[]>();
      return docs.map(toPlainPlayerLink);
    },

    async listLinks(limit?: number): Promise<PlayerLink[]> {
      const query = PlayerLinkModel.find({}).sort({ linkedAt: -1 });
      if (limit !== undefined && limit > 0) {
        query.limit(limit);
      }
      if (session) query.session(session);
      const docs = await query.lean<PlayerLink[]>();
      return docs.map(toPlainPlayerLink);
    },

    async upsertLink(input): Promise<{ link: PlayerLink; created: boolean }> {
      const setFields: Record<string, unknown> = {
        linkedBy: input.linkedBy,
        updatedAt: input.now,
      };
      const unsetFields: Record<string, ''> = {};

      if (input.discordUsername !== undefined && input.discordUsernameKey !== undefined) {
        setFields.discordUsername = input.discordUsername;
        setFields.discordUsernameKey = input.discordUsernameKey;
      }
      if (input.linkedByDiscordId !== undefined) {
        setFields.linkedByDiscordId = input.linkedByDiscordId;
      } else if (input.linkedBy === 'self-verify') {
        unsetFields.linkedByDiscordId = '';
      }

      const update: Record<string, unknown> = {
        $set: setFields,
        $setOnInsert: { linkedAt: input.now },
      };
      if (Object.keys(unsetFields).length > 0) {
        update.$unset = unsetFields;
      }

      const result = await PlayerLinkModel.findOneAndUpdate(
        { playFabId: input.playFabId, discordId: input.discordId },
        update,
        {
          new: true,
          upsert: true,
          includeResultMetadata: true,
          setDefaultsOnInsert: false,
          ...sessionOptions,
        },
      );
      if (!result.value) {
        throw new Error('Failed to upsert PlayerLink');
      }
      return {
        link: toPlainPlayerLink(result.value),
        created: result.lastErrorObject?.updatedExisting === false,
      };
    },

    async deleteLinkByPlayFab(playFabId: string): Promise<PlayerLink | null> {
      const deleted = await PlayerLinkModel.findOneAndDelete(
        { playFabId },
        sessionOptions,
      ).lean<PlayerLink | null>();
      return deleted ? toPlainPlayerLink(deleted) : null;
    },

    async deleteLinkByDiscord(discordId: string): Promise<PlayerLink | null> {
      const deleted = await PlayerLinkModel.findOneAndDelete(
        { discordId },
        sessionOptions,
      ).lean<PlayerLink | null>();
      return deleted ? toPlainPlayerLink(deleted) : null;
    },

    async deleteExactLink(playFabId: string, discordId: string): Promise<PlayerLink | null> {
      const deleted = await PlayerLinkModel.findOneAndDelete(
        { playFabId, discordId },
        sessionOptions,
      ).lean<PlayerLink | null>();
      return deleted ? toPlainPlayerLink(deleted) : null;
    },

    async updateDiscordUsername(
      discordId: string,
      discordUsername: string,
      discordUsernameKey: string,
      now: Date,
    ): Promise<PlayerLink | null> {
      const updated = await PlayerLinkModel.findOneAndUpdate(
        { discordId },
        {
          $set: {
            discordUsername,
            discordUsernameKey,
            updatedAt: now,
          },
        },
        { new: true, ...sessionOptions },
      ).lean<PlayerLink | null>();
      return updated ? toPlainPlayerLink(updated) : null;
    },
  };
}

export interface PlayerLinkService {
  createVerificationCode(input: CreateVerificationCodeInput): Promise<CreateVerificationCodeResult>;
  redeemVerificationCode(input: RedeemVerificationCodeInput): Promise<RedeemVerificationCodeResult>;
  bindAdmin(input: BindAdminInput): Promise<BindAdminResult>;
  unlinkByPlayFab(playFabId: string): Promise<UnlinkResult>;
  unlinkByDiscord(discordId: string): Promise<UnlinkResult>;
  findByPlayFab(playFabId: string): Promise<PlayerLink | null>;
  findByDiscord(discordId: string): Promise<PlayerLink | null>;
  findByDiscordUsername(username: string): Promise<PlayerLink[]>;
  listLinks(options?: ListLinksOptions): Promise<PlayerLink[]>;
  refreshDiscordUsername(discordId: string, username: string): Promise<PlayerLink | null>;
}

/**
 * Core PlayFab <-> Discord identity linking service.
 * Enforces PlayFab vs Discord ID separation, atomic single-use verification codes,
 * conflict detection, and direct owner/senior-admin onboarding bind hooks.
 */
export function createPlayerLinkService(options: PlayerLinkServiceOptions = {}): PlayerLinkService {
  const store = options.store ?? createMongoosePlayerLinkStore();
  const nowFn = options.now ?? (() => new Date());
  const codeGen = options.generateCode ?? generateVerificationCode;
  const defaultTtlMs = options.defaultTtlMs ?? DEFAULT_LINK_CODE_TTL_MS;

  return {
    async createVerificationCode(
      input: CreateVerificationCodeInput,
    ): Promise<CreateVerificationCodeResult> {
      const playFabId = validateAndNormalizePlayFabId(input.playFabId);
      const ttlMs = input.ttlMs ?? defaultTtlMs;
      if (!Number.isFinite(ttlMs) || ttlMs < MIN_LINK_CODE_TTL_MS || ttlMs > MAX_LINK_CODE_TTL_MS) {
        throw new LinkServiceError(
          'INVALID_TTL',
          `Verification code TTL must be between ${MIN_LINK_CODE_TTL_MS / 1000}s and ${MAX_LINK_CODE_TTL_MS / 1000}s`,
        );
      }

      const playerName = cleanOptionalText(input.playerName);
      const serverId = cleanOptionalText(input.serverId);

      // Replace any prior unused codes for this PlayFab ID so only the latest code is active.
      await store.deleteUnusedCodesForPlayFab(playFabId);

      const createdAt = nowFn();
      const expiresAt = new Date(createdAt.getTime() + ttlMs);

      for (let attempt = 0; attempt < MAX_CODE_COLLISION_RETRIES; attempt += 1) {
        const code = normalizeLinkCode(codeGen());
        try {
          const inserted = await store.insertCode({
            code,
            playFabId,
            ...(playerName !== undefined ? { playerName } : {}),
            ...(serverId !== undefined ? { serverId } : {}),
            createdAt,
            expiresAt,
          });
          return {
            code: inserted.code,
            playFabId: inserted.playFabId,
            ...(inserted.playerName !== undefined ? { playerName: inserted.playerName } : {}),
            ...(inserted.serverId !== undefined ? { serverId: inserted.serverId } : {}),
            createdAt: inserted.createdAt,
            expiresAt: inserted.expiresAt,
            ttlMs,
          };
        } catch (error) {
          if (isDuplicateKeyError(error)) continue;
          throw error;
        }
      }

      throw new LinkServiceError(
        'CODE_GENERATION_FAILED',
        'Could not generate a unique verification code after multiple attempts',
      );
    },

    async redeemVerificationCode(
      input: RedeemVerificationCodeInput,
    ): Promise<RedeemVerificationCodeResult> {
      const discordId = validateAndNormalizeDiscordId(input.discordId);
      const rawCode = typeof input.code === 'string' ? normalizeLinkCode(input.code) : '';
      if (rawCode.length < 6 || rawCode.length > 32 || !/^[A-Z0-9-]+$/.test(rawCode)) {
        throw new LinkServiceError(
          'INVALID_CODE',
          'Verification code format is invalid. Check the code issued in-game and try again.',
        );
      }

      const discordUsername = cleanOptionalText(input.discordUsername);
      const discordUsernameKey = discordUsername
        ? normalizeDiscordUsernameKey(discordUsername)
        : undefined;
      const now = nowFn();

      // Atomic consumption prevents concurrent redemption races on the same code.
      const consumed = await store.consumeCodeAtomically(rawCode, now);
      if (!consumed) {
        const existingCode = await store.findCode(rawCode);
        if (!existingCode) {
          throw new LinkServiceError(
            'CODE_NOT_FOUND',
            'Verification code not found. Request a new code in-game.',
          );
        }
        if (existingCode.consumedAt !== undefined) {
          throw new LinkServiceError(
            'CODE_ALREADY_USED',
            'That verification code has already been used. Request a new code in-game if needed.',
          );
        }
        throw new LinkServiceError(
          'CODE_EXPIRED',
          'That verification code has expired. Request a new code in-game.',
        );
      }

      const playFabId = validateAndNormalizePlayFabId(consumed.playFabId);

      const bind = async (activeStore: PlayerLinkStore) => {
        const byPlayFab = await activeStore.findLinkByPlayFab(playFabId);
        const byDiscord = await activeStore.findLinkByDiscord(discordId);

        if (byPlayFab && byPlayFab.discordId !== discordId) {
          throw new LinkServiceError(
            'PLAYFAB_CONFLICT',
            `PlayFab ID ${playFabId} is already linked to another Discord account. Ask a senior admin to unlink it first.`,
          );
        }
        if (byDiscord && byDiscord.playFabId !== playFabId) {
          throw new LinkServiceError(
            'DISCORD_CONFLICT',
            `Your Discord account is already linked to PlayFab ID ${byDiscord.playFabId}. Unlink it first before linking a different PlayFab ID.`,
          );
        }

        return activeStore.upsertLink({
          playFabId,
          discordId,
          ...(discordUsername !== undefined ? { discordUsername } : {}),
          ...(discordUsernameKey !== undefined ? { discordUsernameKey } : {}),
          linkedBy: 'self-verify',
          now,
        });
      };

      try {
        const { link, created } = store.runInTransaction
          ? await store.runInTransaction(bind)
          : await bind(store);

        return {
          link,
          created,
          code: consumed.code,
          ...(consumed.playerName !== undefined ? { playerName: consumed.playerName } : {}),
          ...(consumed.serverId !== undefined ? { serverId: consumed.serverId } : {}),
        };
      } catch (error) {
        if (
          error instanceof LinkServiceError &&
          (error.code === 'PLAYFAB_CONFLICT' || error.code === 'DISCORD_CONFLICT')
        ) {
          await store.unconsumeCode(consumed.code, now);
        } else if (isDuplicateKeyError(error)) {
          await store.unconsumeCode(consumed.code, now);
          throw new LinkServiceError(
            'ALREADY_LINKED',
            'This PlayFab ID or Discord account was linked concurrently. Check your current link status.',
          );
        }
        throw error;
      }
    },

    async bindAdmin(input: BindAdminInput): Promise<BindAdminResult> {
      const playFabId = validateAndNormalizePlayFabId(input.playFabId);
      const discordId = validateAndNormalizeDiscordId(input.discordId);
      const linkedBy: LinkSource = input.linkedBy ?? 'onboarding';
      const linkedByDiscordId =
        input.linkedByDiscordId !== undefined
          ? validateAndNormalizeDiscordId(input.linkedByDiscordId)
          : undefined;
      const discordUsername = cleanOptionalText(input.discordUsername);
      const discordUsernameKey = discordUsername
        ? normalizeDiscordUsernameKey(discordUsername)
        : undefined;

      if (!store.runInTransaction) {
        throw new Error(
          'PlayerLinkStore must implement runInTransaction for atomic identity binding',
        );
      }

      const execute = async (activeStore: PlayerLinkStore): Promise<BindAdminResult> => {
        const now = nowFn();
        const byPlayFab = await activeStore.findLinkByPlayFab(playFabId);
        const byDiscord = await activeStore.findLinkByDiscord(discordId);
        // Last point before the first write: nothing below awaits until a write has started.
        input.signal?.throwIfAborted();

        const replacedLinks: PlayerLink[] = [];

        if (byPlayFab && byPlayFab.discordId !== discordId) {
          if (!input.force) {
            throw new LinkServiceError(
              'PLAYFAB_CONFLICT',
              `PlayFab ID ${playFabId} is already linked to Discord user ${byPlayFab.discordId}. Pass force or unlink first.`,
            );
          }
          const removed = await activeStore.deleteExactLink(playFabId, byPlayFab.discordId);
          if (!removed) {
            throw new StaleLinkReplacementError();
          }
          replacedLinks.push(removed);
        }

        if (byDiscord && byDiscord.playFabId !== playFabId) {
          if (!input.force) {
            throw new LinkServiceError(
              'DISCORD_CONFLICT',
              `Discord user ${discordId} is already linked to PlayFab ID ${byDiscord.playFabId}. Pass force or unlink first.`,
            );
          }
          const removed = await activeStore.deleteExactLink(byDiscord.playFabId, discordId);
          if (!removed) {
            throw new StaleLinkReplacementError();
          }
          replacedLinks.push(removed);
        }

        const { link, created } = await activeStore.upsertLink({
          playFabId,
          discordId,
          ...(discordUsername !== undefined ? { discordUsername } : {}),
          ...(discordUsernameKey !== undefined ? { discordUsernameKey } : {}),
          linkedBy,
          ...(linkedByDiscordId !== undefined ? { linkedByDiscordId } : {}),
          now,
        });

        // Unused self-verify codes are now obsolete; cleanup stays in the same transaction so
        // its failure cannot leave a committed replacement that the caller never sees.
        await activeStore.deleteUnusedCodesForPlayFab(playFabId);

        return { link, created, replacedLinks };
      };

      for (let attempt = 1; ; attempt += 1) {
        try {
          return await store.runInTransaction(execute);
        } catch (error) {
          const contended =
            error instanceof StaleLinkReplacementError || isDuplicateKeyError(error);
          if (!contended || attempt >= MAX_LINK_TRANSACTION_ATTEMPTS) {
            throw error;
          }
        }
      }
    },

    async unlinkByPlayFab(playFabId: string): Promise<UnlinkResult> {
      const normalized = validateAndNormalizePlayFabId(playFabId);
      const removed = await store.deleteLinkByPlayFab(normalized);
      return removed ? { unlinked: true, link: removed } : { unlinked: false };
    },

    async unlinkByDiscord(discordId: string): Promise<UnlinkResult> {
      const normalized = validateAndNormalizeDiscordId(discordId);
      const removed = await store.deleteLinkByDiscord(normalized);
      return removed ? { unlinked: true, link: removed } : { unlinked: false };
    },

    async findByPlayFab(playFabId: string): Promise<PlayerLink | null> {
      const normalized = validateAndNormalizePlayFabId(playFabId);
      return store.findLinkByPlayFab(normalized);
    },

    async findByDiscord(discordId: string): Promise<PlayerLink | null> {
      const normalized = validateAndNormalizeDiscordId(discordId);
      return store.findLinkByDiscord(normalized);
    },

    async findByDiscordUsername(username: string): Promise<PlayerLink[]> {
      const key = normalizeDiscordUsernameKey(username);
      if (key.length === 0) return [];
      return store.findLinksByDiscordUsernameKey(key);
    },

    async listLinks(options: ListLinksOptions = {}): Promise<PlayerLink[]> {
      return store.listLinks(options.limit);
    },

    async refreshDiscordUsername(discordId: string, username: string): Promise<PlayerLink | null> {
      const normalizedId = validateAndNormalizeDiscordId(discordId);
      const cleaned = cleanOptionalText(username);
      if (!cleaned) return null;
      return store.updateDiscordUsername(
        normalizedId,
        cleaned,
        normalizeDiscordUsernameKey(cleaned),
        nowFn(),
      );
    },
  };
}

/** Default singleton service backed by Mongoose models. */
export const defaultPlayerLinkService: PlayerLinkService = createPlayerLinkService();
