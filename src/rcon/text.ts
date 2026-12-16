/** Sanitize trailing RCON text before interpolation into a single command. */
export function sanitizeRconFreeText(value: string | null | undefined, maxLength: number): string {
  return (value ?? '')
    .replace(/[\p{Cc};|"\\]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength)
    .trim();
}
