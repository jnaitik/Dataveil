/**
 * Checksum-Based PII Detection Validators.
 *
 * Replaces pattern-only PII guesses with deterministic validators on a sample of values:
 * - Luhn (credit cards)
 * - Verhoeff (12-digit Aadhaar-style numbers)
 * - PAN format (Indian PAN: AAAAA1111A)
 * - IBAN mod-97
 * - Email (RFC 5322 simple)
 * - Phone (international patterns)
 * - IPv4
 *
 * Reports match rate per column, never the matched values themselves.
 * Columns above a threshold are excluded from the AI payload by default.
 */

export type PiiType = 'credit_card' | 'aadhaar' | 'pan' | 'iban' | 'email' | 'phone' | 'ipv4';

export interface PiiValidationResult {
  piiType: PiiType;
  matchCount: number;
  sampleSize: number;
  matchRate: number; // 0-1
  label: string;
}

export interface ColumnPiiReport {
  columnName: string;
  detections: PiiValidationResult[];
  isPiiLikely: boolean; // any detection > threshold
  highestMatchType?: PiiType;
  highestMatchRate: number;
}

const PII_THRESHOLD = 0.3; // 30% match rate triggers PII flag

// ─── Luhn Algorithm (Credit Cards) ───────────────────────────────────────────

export function luhnCheck(value: string): boolean {
  const digits = value.replace(/[\s-]/g, '');
  if (!/^\d{13,19}$/.test(digits)) return false;

  let sum = 0;
  let alternate = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = parseInt(digits[i], 10);
    if (alternate) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alternate = !alternate;
  }
  return sum % 10 === 0;
}

// ─── Verhoeff Algorithm (12-digit Aadhaar-style) ────────────────────────────

const VERHOEFF_D = [
  [0,1,2,3,4,5,6,7,8,9],
  [1,2,3,4,0,6,7,8,9,5],
  [2,3,4,0,1,7,8,9,5,6],
  [3,4,0,1,2,8,9,5,6,7],
  [4,0,1,2,3,9,5,6,7,8],
  [5,9,8,7,6,0,4,3,2,1],
  [6,5,9,8,7,1,0,4,3,2],
  [7,6,5,9,8,2,1,0,4,3],
  [8,7,6,5,9,3,2,1,0,4],
  [9,8,7,6,5,4,3,2,1,0],
];

const VERHOEFF_P = [
  [0,1,2,3,4,5,6,7,8,9],
  [1,5,7,6,2,8,3,0,9,4],
  [5,8,0,3,7,9,6,1,4,2],
  [8,9,1,6,0,4,3,5,2,7],
  [9,4,5,3,1,2,6,8,7,0],
  [4,2,8,6,5,7,3,9,0,1],
  [2,7,9,3,8,0,6,4,1,5],
  [7,0,4,6,9,1,3,2,5,8],
];

const VERHOEFF_INV = [0,4,3,2,1,5,6,7,8,9];

/**
 * Computes the Verhoeff check digit for a numeric string (for testing and validation).
 */
export function computeVerhoeffCheckDigit(partialDigits: string): string {
  const digits = partialDigits.replace(/[\s-]/g, '');
  let c = 0;
  const len = digits.length;
  for (let i = 0; i < len; i++) {
    c = VERHOEFF_D[c][VERHOEFF_P[(i + 1) % 8][parseInt(digits[len - 1 - i], 10)]];
  }
  return String(VERHOEFF_INV[c]);
}

export function verhoeffCheck(value: string): boolean {
  const digits = value.replace(/[\s-]/g, '');
  if (!/^\d{12}$/.test(digits)) return false;

  let c = 0;
  const len = digits.length;
  for (let i = 0; i < len; i++) {
    c = VERHOEFF_D[c][VERHOEFF_P[i % 8][parseInt(digits[len - 1 - i], 10)]];
  }
  return c === 0;
}

// ─── Indian PAN Format (AAAAA1111A) ─────────────────────────────────────────

export function panCheck(value: string): boolean {
  const trimmed = value.trim().toUpperCase();
  return /^[A-Z]{5}\d{4}[A-Z]$/.test(trimmed);
}

// ─── IBAN Mod-97 ────────────────────────────────────────────────────────────

export function ibanCheck(value: string): boolean {
  const cleaned = value.replace(/[\s-]/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{4,30}$/.test(cleaned)) return false;

  // Move first 4 chars to end
  const rearranged = cleaned.slice(4) + cleaned.slice(0, 4);

  // Convert letters to numbers (A=10, B=11, ..., Z=35)
  let numStr = '';
  for (const ch of rearranged) {
    if (ch >= 'A' && ch <= 'Z') {
      numStr += (ch.charCodeAt(0) - 55).toString();
    } else {
      numStr += ch;
    }
  }

  // Mod-97 on large number (process in chunks)
  let remainder = 0;
  for (let i = 0; i < numStr.length; i++) {
    remainder = (remainder * 10 + parseInt(numStr[i], 10)) % 97;
  }

  return remainder === 1;
}

// ─── Email (Simple RFC 5322) ────────────────────────────────────────────────

export function emailCheck(value: string): boolean {
  const trimmed = value.trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmed);
}

// ─── Phone (International Patterns) ────────────────────────────────────────

const DATE_PATTERN = /^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$|^\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}$/;

export function phoneCheck(value: string): boolean {
  const trimmed = value.trim();
  // Reject date strings (e.g. 2026-01-15 -> 20260115 would otherwise look like 8 digits)
  if (DATE_PATTERN.test(trimmed)) return false;

  const cleaned = trimmed.replace(/[\s()-]/g, '');
  // International (+ followed by 7-15 digits) or standard 10-15 digit phone numbers
  if (cleaned.startsWith('+')) {
    return /^\+\d{7,15}$/.test(cleaned);
  }
  return /^\d{10,15}$/.test(cleaned);
}

// ─── IPv4 ───────────────────────────────────────────────────────────────────

export function ipv4Check(value: string): boolean {
  const trimmed = value.trim();
  const parts = trimmed.split('.');
  if (parts.length !== 4) return false;
  return parts.every((p) => {
    const n = Number(p);
    return /^\d{1,3}$/.test(p) && n >= 0 && n <= 255;
  });
}

// ─── Column-Level PII Analysis ──────────────────────────────────────────────

const VALIDATORS: Array<{ type: PiiType; label: string; check: (v: string) => boolean }> = [
  { type: 'credit_card', label: 'Credit Card (Luhn)', check: luhnCheck },
  { type: 'aadhaar', label: 'Aadhaar-style 12-digit (Verhoeff)', check: verhoeffCheck },
  { type: 'pan', label: 'Indian PAN', check: panCheck },
  { type: 'iban', label: 'IBAN (Mod-97)', check: ibanCheck },
  { type: 'email', label: 'Email Address', check: emailCheck },
  { type: 'phone', label: 'Phone Number', check: phoneCheck },
  { type: 'ipv4', label: 'IPv4 Address', check: ipv4Check },
];

/**
 * Validate a sample of column values against all PII validators.
 * Returns detection results for each type that has any matches.
 */
export function validateColumnPii(columnName: string, sampleValues: string[]): ColumnPiiReport {
  const detections: PiiValidationResult[] = [];
  let highestMatchRate = 0;
  let highestMatchType: PiiType | undefined;

  const nonEmpty = sampleValues.filter((v) => v.trim() !== '');
  if (nonEmpty.length === 0) {
    return { columnName, detections, isPiiLikely: false, highestMatchRate: 0 };
  }

  for (const validator of VALIDATORS) {
    let matchCount = 0;
    for (const val of nonEmpty) {
      if (validator.check(val)) {
        matchCount++;
      }
    }

    if (matchCount > 0) {
      const matchRate = matchCount / nonEmpty.length;
      detections.push({
        piiType: validator.type,
        matchCount,
        sampleSize: nonEmpty.length,
        matchRate: Math.round(matchRate * 1000) / 1000,
        label: validator.label,
      });

      if (matchRate > highestMatchRate) {
        highestMatchRate = matchRate;
        highestMatchType = validator.type;
      }
    }
  }

  return {
    columnName,
    detections,
    isPiiLikely: highestMatchRate >= PII_THRESHOLD,
    highestMatchType,
    highestMatchRate: Math.round(highestMatchRate * 1000) / 1000,
  };
}

/**
 * Run PII validation across all columns in a dataset.
 */
export function validateDatasetPii(
  columns: Array<{ name: string; sampleValues: string[] }>
): ColumnPiiReport[] {
  return columns.map((col) => validateColumnPii(col.name, col.sampleValues));
}
