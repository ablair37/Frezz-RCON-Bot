import type { FileConfig, ThresholdStep } from '../../config/index.js';
import type { AdminIdentity, Warn } from '../../db/index.js';

export type WarnSettings = FileConfig['warns'];
export type WarnOperation = 'warn' | 'unwarn' | 'resetwarnings';
export interface WarnInput {
  serverId: string;
  playerId: string;
  playerName: string;
  admin: AdminIdentity;
  reason?: string;
}
export interface WarnAction extends WarnInput {
  eventId: string;
  action: ThresholdStep['action'];
  durationMinutes?: number;
  message: string;
  count: number;
}
export interface WarnActionResult {
  success: boolean;
  applied?: string[];
  failed?: string[];
  skipped?: string[];
  auditFailed?: boolean;
  messageFailed?: string[];
  /** Safe diagnostic text, without raw network errors or secrets. */
  detail?: string;
}
export type WarnExecutor = (action: WarnAction) => Promise<WarnActionResult>;
export interface WarnResult {
  operation: WarnOperation;
  previousCount: number;
  count: number;
  /** Count reached before a completed finite escalation cycle resets it. */
  reachedCount?: number;
  action?: WarnAction;
  actionResult?: WarnActionResult;
  reportFailed?: boolean;
  resetFailed?: boolean;
}
export interface WarnEvent extends WarnInput {
  eventId: string;
  date: Date;
  result: WarnResult;
}
export interface WarnStore {
  countActive(playerId: string, now: Date): Promise<number>;
  /** Insert one warning and refresh active warnings to the new expiry (legacy behavior). */
  add(warn: Warn): Promise<void>;
  removeOne(playerId: string, now: Date): Promise<boolean>;
  reset(playerId: string): Promise<void>;
}
export interface WarnServiceOptions {
  settings: WarnSettings;
  store: WarnStore;
  execute: WarnExecutor;
  report?: (event: WarnEvent) => Promise<void>;
  now?: () => Date;
  effectTimeoutMs?: number;
}
