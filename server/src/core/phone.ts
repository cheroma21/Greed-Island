/**
 * Normalizes a US (NANP) phone number to E.164 (`+1NXXNXXXXXX`).
 * Returns null for anything that isn't a plausible US number. The game is
 * Baton Rouge-only, so other countries aren't accepted.
 */
export function normalizeUsPhone(input: string): string | null {
  if (!/^[\d\s().+-]+$/.test(input.trim())) return null;
  let digits = input.replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) digits = digits.slice(1);
  if (digits.length !== 10) return null;
  // NANP: area code and exchange both start with 2-9; N11 codes are service numbers.
  if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(digits)) return null;
  if (digits.slice(1, 3) === '11' || digits.slice(4, 6) === '11') return null;
  return '+1' + digits;
}

/** Shows only the last four digits, for confirmations and logs. */
export function maskPhone(e164: string): string {
  return '•••-•••-' + e164.slice(-4);
}

export const VERIFICATION_RULES = {
  /** How long a started verification can be confirmed. */
  ttlSeconds: 10 * 60,
  /** Wrong codes allowed per verification before it's burned. */
  maxAttempts: 5,
  /** Verification starts per account per rolling hour. */
  maxStartsPerUserPerHour: 3,
  /** Verification starts per phone number per rolling day (across all accounts). */
  maxStartsPerPhonePerDay: 5,
} as const;

export function isValidCodeFormat(code: string): boolean {
  return /^\d{4,10}$/.test(code);
}
