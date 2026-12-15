import { randomUUID } from 'node:crypto';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  StringSelectMenuBuilder,
  type InteractionEditReplyOptions,
  type InteractionUpdateOptions,
} from 'discord.js';

/*
 * Buttons and menus that wait for the user who ran the command. Every prompt:
 * - only accepts clicks from that user (others get an ephemeral "not yours" reply),
 * - times out and removes its components,
 * - is awaited by the caller, so errors reach the command's error handling.
 * Clicks on an expired prompt are answered by the router (see `isExpiredPrompt`).
 */

export const PROMPT_PREFIX = 'prompt:';
export const DEFAULT_TIMEOUT_MS = 30_000;
const NO_MENTIONS: { parse: [] } = { parse: [] };

const active = new Set<string>();

/** True for a prompt component whose prompt has finished: nobody else will answer it. */
export function isExpiredPrompt(customId: string): boolean {
  if (!customId.startsWith(PROMPT_PREFIX)) return false;
  const nonce = customId.slice(PROMPT_PREFIX.length).split(':')[0] ?? '';
  return !active.has(nonce);
}

export function isPromptComponent(customId: string): boolean {
  return customId.startsWith(PROMPT_PREFIX);
}

/** A clicked button or menu, as much of it as prompts use. */
export interface ComponentLike {
  customId: string;
  user: { id: string };
  values?: string[];
  reply(options: {
    content: string;
    flags: MessageFlags.Ephemeral;
    allowedMentions: { parse: [] };
  }): Promise<unknown>;
  update(options: InteractionUpdateOptions): Promise<unknown>;
}

export interface CollectorLike {
  on(event: 'collect', listener: (component: ComponentLike) => void): unknown;
  on(event: 'end', listener: () => void): unknown;
  stop(reason?: string): void;
}

export interface PromptMessageLike {
  createMessageComponentCollector(options: { time: number }): CollectorLike;
}

/** The command interaction that owns the prompt. It must already be deferred or replied to. */
export interface PromptOwner {
  user: { id: string };
  editReply(options: InteractionEditReplyOptions): Promise<PromptMessageLike>;
}

export type PromptResult = { kind: 'picked'; component: ComponentLike } | { kind: 'timeout' };

async function runPrompt(
  owner: PromptOwner,
  build: (nonce: string) => InteractionEditReplyOptions,
  timeoutMs: number,
): Promise<PromptResult> {
  const nonce = randomUUID();
  active.add(nonce);
  try {
    const message = await owner.editReply({ ...build(nonce), allowedMentions: NO_MENTIONS });
    return await new Promise<PromptResult>((resolve) => {
      const collector = message.createMessageComponentCollector({ time: timeoutMs });
      let settled = false;
      collector.on('collect', (component) => {
        if (settled || !component.customId.startsWith(`${PROMPT_PREFIX}${nonce}:`)) return;
        if (component.user.id !== owner.user.id) {
          component
            .reply({
              content: `Only <@${owner.user.id}> can use these buttons.`,
              flags: MessageFlags.Ephemeral,
              allowedMentions: NO_MENTIONS,
            })
            .catch(() => undefined);
          return;
        }
        settled = true;
        collector.stop('picked');
        resolve({ kind: 'picked', component });
      });
      collector.on('end', () => {
        if (settled) return;
        settled = true;
        resolve({ kind: 'timeout' });
      });
    });
  } finally {
    active.delete(nonce);
  }
}

async function expire(owner: PromptOwner, content: string): Promise<void> {
  try {
    await owner.editReply({ content, components: [], allowedMentions: NO_MENTIONS });
  } catch {
    // The reply may be gone (deleted, or the 15-minute token expired); nothing left to update.
  }
}

export type ConfirmResult = 'confirmed' | 'cancelled' | 'timeout';

export interface ConfirmOptions {
  /** The question, e.g. "Ban Bob (ABC123) on EU #1 for 60 minutes?" Escape user text first. */
  prompt: string;
  confirmLabel?: string;
  /** Red confirm button for destructive actions. Default true. */
  danger?: boolean;
  timeoutMs?: number;
}

/**
 * Shows Confirm / Cancel on the command's reply and waits. Only `confirmed` means go ahead.
 * After it returns, keep using `editReply` on the command interaction to report the outcome.
 */
export async function confirm(owner: PromptOwner, options: ConfirmOptions): Promise<ConfirmResult> {
  const result = await runPrompt(
    owner,
    (nonce) => ({
      content: options.prompt,
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(`${PROMPT_PREFIX}${nonce}:yes`)
            .setLabel(options.confirmLabel ?? 'Confirm')
            .setStyle(options.danger === false ? ButtonStyle.Primary : ButtonStyle.Danger),
          new ButtonBuilder()
            .setCustomId(`${PROMPT_PREFIX}${nonce}:no`)
            .setLabel('Cancel')
            .setStyle(ButtonStyle.Secondary),
        ),
      ],
    }),
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  if (result.kind === 'timeout') {
    await expire(owner, `${options.prompt}\nTimed out: nothing was done.`);
    return 'timeout';
  }
  const yes = result.component.customId.endsWith(':yes');
  await result.component.update({
    content: yes ? options.prompt : `${options.prompt}\nCancelled: nothing was done.`,
    components: [],
    allowedMentions: NO_MENTIONS,
  });
  return yes ? 'confirmed' : 'cancelled';
}

export interface ChoiceOption {
  label: string;
  value: string;
  description?: string;
}

export type ChooseResult =
  { kind: 'chosen'; value: string } | { kind: 'cancelled' } | { kind: 'timeout' };

/** Shows a select menu (max 25 options) plus Cancel and waits for the command's user to pick. */
export async function choose(
  owner: PromptOwner,
  options: { prompt: string; choices: readonly ChoiceOption[]; timeoutMs?: number },
): Promise<ChooseResult> {
  if (options.choices.length === 0 || options.choices.length > 25) {
    throw new RangeError(`choose() needs 1-25 choices, got ${options.choices.length}`);
  }
  const result = await runPrompt(
    owner,
    (nonce) => ({
      content: options.prompt,
      components: [
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
          new StringSelectMenuBuilder()
            .setCustomId(`${PROMPT_PREFIX}${nonce}:pick`)
            .setPlaceholder('Pick one')
            .addOptions(
              options.choices.map((c) => ({
                label: c.label.slice(0, 100),
                value: c.value,
                ...(c.description ? { description: c.description.slice(0, 100) } : {}),
              })),
            ),
        ),
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(`${PROMPT_PREFIX}${nonce}:no`)
            .setLabel('Cancel')
            .setStyle(ButtonStyle.Secondary),
        ),
      ],
    }),
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  if (result.kind === 'timeout') {
    await expire(owner, `${options.prompt}\nTimed out: nothing was done.`);
    return { kind: 'timeout' };
  }
  const value = result.component.values?.[0];
  const picked = result.component.customId.endsWith(':pick') && value !== undefined;
  await result.component.update({
    content: picked ? options.prompt : `${options.prompt}\nCancelled: nothing was done.`,
    components: [],
    allowedMentions: NO_MENTIONS,
  });
  return picked ? { kind: 'chosen', value } : { kind: 'cancelled' };
}
