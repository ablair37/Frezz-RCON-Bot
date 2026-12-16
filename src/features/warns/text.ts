import { escapeMaskedLink } from 'discord.js';
import { escapeDiscordText } from '../moderation/report.js';

/** Also disable masked links, including before the shared moderation escape fix lands. */
export function escapeWarnText(value: string): string {
  return escapeMaskedLink(escapeDiscordText(value));
}
