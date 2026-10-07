/** "around 14:00 UTC" — the brand's timezone is not known on this side. */
export function etaText(at: Date): string {
  const hours = String(at.getUTCHours()).padStart(2, '0');
  const minutes = String(at.getUTCMinutes()).padStart(2, '0');
  return `around ${hours}:${minutes} UTC`;
}
