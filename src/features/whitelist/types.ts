import type { AdminIdentity } from '../../db/index.js';

export interface WhitelistEntryRecord {
  playFabId: string;
  addedAt: Date;
  addedBy?: AdminIdentity;
}

export interface WhitelistRecord {
  serverId: string;
  enabled: boolean;
  players: WhitelistEntryRecord[];
  updatedAt: Date;
}

/** Read-only view returned by the service, including config defaults when no record exists yet. */
export interface ServerWhitelist {
  serverId: string;
  enabled: boolean;
  players: readonly WhitelistEntryRecord[];
  updatedAt: Date | null;
}

export interface EnableWhitelistOptions {
  /** Override the server's config default for kicking online non-whitelisted players. */
  kickOnline?: boolean;
}

export interface EnforcementFailure {
  playFabId: string;
  error: string;
}

export interface EnforcementResult {
  serverId: string;
  checked: number;
  kicked: string[];
  failed: EnforcementFailure[];
}

export interface EnableResult {
  whitelist: ServerWhitelist;
  enforcement: EnforcementResult | null;
}

export interface ToggleResult extends EnableResult {
  enabled: boolean;
}

export interface AddPlayerResult {
  added: boolean;
  playFabId: string;
  whitelist: ServerWhitelist;
}

export interface RemovePlayerResult {
  removed: boolean;
  playFabId: string;
  whitelist: ServerWhitelist;
}

export interface ClearPlayersResult {
  removed: number;
  whitelist: ServerWhitelist;
}

export type LoginCheckResult =
  | { action: 'ignored' }
  | { action: 'disabled' }
  | { action: 'whitelisted'; playFabId: string }
  | { action: 'admin'; playFabId: string }
  | { action: 'admin-unknown'; playFabId: string }
  | { action: 'kicked'; playFabId: string }
  | { action: 'failed'; playFabId: string; error: string };

export class WhitelistError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WhitelistError';
  }
}

export class WhitelistValidationError extends WhitelistError {
  constructor(message: string) {
    super(message);
    this.name = 'WhitelistValidationError';
  }
}

export class WhitelistServerNotFoundError extends WhitelistError {
  constructor(serverId: string) {
    super(`Unknown server "${serverId}"`);
    this.name = 'WhitelistServerNotFoundError';
  }
}
