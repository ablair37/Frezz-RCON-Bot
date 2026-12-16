import type { Coordinates } from '../../db/index.js';
import type { OnlinePlayer } from '../../servers/index.js';

export type TeleportCoordinates = Coordinates;

export class TeleportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TeleportError';
  }
}

export class TeleportValidationError extends TeleportError {
  constructor(message: string) {
    super(message);
    this.name = 'TeleportValidationError';
  }
}

export class TeleportNotFoundError extends TeleportError {
  constructor(message: string) {
    super(message);
    this.name = 'TeleportNotFoundError';
  }
}

export class TeleportConflictError extends TeleportError {
  constructor(message: string) {
    super(message);
    this.name = 'TeleportConflictError';
  }
}

export class TeleportDisabledError extends TeleportError {
  constructor(message: string) {
    super(message);
    this.name = 'TeleportDisabledError';
  }
}

export class TeleportMapUnknownError extends TeleportError {
  constructor(message: string) {
    super(message);
    this.name = 'TeleportMapUnknownError';
  }
}

export interface TeleportLocationRecord {
  map: string;
  mapKey: string;
  name: string;
  nameKey: string;
  aliases: string[];
  aliasKeys: string[];
  coordinates: Coordinates;
  updatedAt: Date;
}

export interface CreateTeleportInput {
  map: string;
  name: string;
  coordinates: Coordinates;
  aliases?: readonly string[];
}

export interface UpdateTeleportInput {
  newName?: string;
  coordinates?: Coordinates;
  aliases?: readonly string[];
}

export type TeleportExecutionResult =
  | {
      ok: true;
      command: string;
      response: string;
    }
  | {
      ok: false;
      command: string;
      error: string;
      response?: string;
    };

export interface TeleportWithResult {
  ok: boolean;
  admin: TeleportExecutionResult;
  target: TeleportExecutionResult;
}

export type TeleportPlayerResolution =
  | { kind: 'found'; player: OnlinePlayer }
  | { kind: 'ambiguous'; candidates: OnlinePlayer[] }
  | { kind: 'not_found' };
