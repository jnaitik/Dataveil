/**
 * Phase 12: Checksum-Based PII Validator Tests
 *
 * Tests Luhn, Verhoeff, PAN, IBAN, Email, Phone, IPv4 validators
 * with known valid and invalid samples. Never outputs matched values.
 */

import { describe, it, expect } from 'vitest';
import {
  luhnCheck,
  verhoeffCheck,
  computeVerhoeffCheckDigit,
  panCheck,
  ibanCheck,
  emailCheck,
  phoneCheck,
  ipv4Check,
  validateColumnPii,
  validateDatasetPii,
} from '../csv/checksumValidators';
import { profileCsvData } from '../csv/profiler';
import { buildAiPayload } from '../ai/payload';

describe('Luhn (Credit Card) Validator', () => {
  it('validates known valid card numbers', () => {
    expect(luhnCheck('4111111111111111')).toBe(true);
    expect(luhnCheck('5500000000000004')).toBe(true);
    expect(luhnCheck('4111 1111 1111 1111')).toBe(true);
    expect(luhnCheck('4111-1111-1111-1111')).toBe(true);
  });

  it('rejects invalid card numbers', () => {
    expect(luhnCheck('4111111111111112')).toBe(false);
    expect(luhnCheck('1234567890')).toBe(false);
    expect(luhnCheck('not-a-number')).toBe(false);
    expect(luhnCheck('')).toBe(false);
    expect(luhnCheck('12345')).toBe(false);
  });
});

describe('Verhoeff (Aadhaar-style 12-digit) Validator', () => {
  it('validates known valid 12-digit numbers and catches single-digit or transposition errors', () => {
    const base11 = '23456789012';
    const checkDigit = computeVerhoeffCheckDigit(base11);
    const valid12 = base11 + checkDigit;

    expect(verhoeffCheck(valid12)).toBe(true);
    expect(verhoeffCheck(`${valid12.slice(0, 4)}-${valid12.slice(4, 8)}-${valid12.slice(8)}`)).toBe(true);

    // Mutate one digit -> must fail
    const mutatedDigit = String((Number(valid12[0]) + 1) % 10) + valid12.slice(1);
    expect(verhoeffCheck(mutatedDigit)).toBe(false);

    // Transpose adjacent digits -> must fail
    const transposed = valid12[1] + valid12[0] + valid12.slice(2);
    expect(verhoeffCheck(transposed)).toBe(false);
  });

  it('rejects non-12-digit inputs', () => {
    expect(verhoeffCheck('12345')).toBe(false);
    expect(verhoeffCheck('1234567890123')).toBe(false);
    expect(verhoeffCheck('abcdefghijkl')).toBe(false);
    expect(verhoeffCheck('')).toBe(false);
  });
});

describe('Indian PAN Format Validator', () => {
  it('validates correct PAN format', () => {
    expect(panCheck('ABCDE1234F')).toBe(true);
    expect(panCheck('ZZZZZ9999Z')).toBe(true);
    expect(panCheck('abcde1234f')).toBe(true);
  });

  it('rejects incorrect PAN format', () => {
    expect(panCheck('12345ABCDE')).toBe(false);
    expect(panCheck('ABCDE12345')).toBe(false);
    expect(panCheck('ABC')).toBe(false);
    expect(panCheck('')).toBe(false);
  });
});

describe('IBAN Mod-97 Validator', () => {
  it('validates known valid IBANs', () => {
    expect(ibanCheck('GB29 NWBK 6016 1331 9268 19')).toBe(true);
    expect(ibanCheck('DE89370400440532013000')).toBe(true);
  });

  it('rejects invalid IBANs', () => {
    expect(ibanCheck('GB29 NWBK 6016 1331 9268 20')).toBe(false);
    expect(ibanCheck('XX00000000000000')).toBe(false);
    expect(ibanCheck('not-an-iban')).toBe(false);
    expect(ibanCheck('')).toBe(false);
  });
});

describe('Email Validator', () => {
  it('validates standard email formats', () => {
    expect(emailCheck('test@example.com')).toBe(true);
    expect(emailCheck('user.name@domain.co.uk')).toBe(true);
    expect(emailCheck('a@b.cc')).toBe(true);
  });

  it('rejects invalid email formats', () => {
    expect(emailCheck('not-an-email')).toBe(false);
    expect(emailCheck('@domain.com')).toBe(false);
    expect(emailCheck('user@')).toBe(false);
    expect(emailCheck('')).toBe(false);
  });
});

describe('Phone Number Validator', () => {
  it('validates various phone formats', () => {
    expect(phoneCheck('+1234567890')).toBe(true);
    expect(phoneCheck('1234567890')).toBe(true);
    expect(phoneCheck('+91 98765 43210')).toBe(true);
    expect(phoneCheck('(555) 123-4567')).toBe(true);
  });

  it('rejects non-phone strings and ISO/slash dates', () => {
    expect(phoneCheck('not-a-phone')).toBe(false);
    expect(phoneCheck('123')).toBe(false);
    expect(phoneCheck('')).toBe(false);
    expect(phoneCheck('2026-01-15')).toBe(false);
    expect(phoneCheck('01/15/2026')).toBe(false);
    expect(phoneCheck('15000.50')).toBe(false);
  });
});

describe('IPv4 Validator', () => {
  it('validates standard IPv4 addresses', () => {
    expect(ipv4Check('192.168.1.1')).toBe(true);
    expect(ipv4Check('10.0.0.1')).toBe(true);
    expect(ipv4Check('255.255.255.255')).toBe(true);
    expect(ipv4Check('0.0.0.0')).toBe(true);
  });

  it('rejects invalid IPv4 addresses', () => {
    expect(ipv4Check('256.1.1.1')).toBe(false);
    expect(ipv4Check('192.168.1')).toBe(false);
    expect(ipv4Check('192.168.1.1.1')).toBe(false);
    expect(ipv4Check('not-an-ip')).toBe(false);
    expect(ipv4Check('')).toBe(false);
  });
});

describe('Column PII Validation & Payload Exclusion', () => {
  it('detects email column', () => {
    const result = validateColumnPii('contact', [
      'alice@example.com',
      'bob@test.org',
      'charlie@domain.co',
      'dave@mail.com',
    ]);
    expect(result.isPiiLikely).toBe(true);
    expect(result.highestMatchType).toBe('email');
    expect(result.highestMatchRate).toBe(1);
  });

  it('reports zero detections for numeric column', () => {
    const result = validateColumnPii('revenue', ['15000', '22000', '8500', '31000']);
    expect(result.detections.length).toBe(0);
    expect(result.isPiiLikely).toBe(false);
  });

  it('never includes matched values in result', () => {
    const result = validateColumnPii('card_number', [
      '4111111111111111',
      '5500000000000004',
    ]);
    const resultStr = JSON.stringify(result);
    expect(resultStr).not.toContain('4111111111111111');
    expect(resultStr).not.toContain('5500000000000004');
  });

  it('auto-flags innocuous column name via checksum validator and excludes from AI payload', () => {
    const profile = profileCsvData(
      'cards.csv',
      ['col_x', 'amount'],
      [
        ['4111111111111111', '100'],
        ['5500000000000004', '200'],
      ],
      100
    );

    const colX = profile.columns.find((c) => c.name === 'col_x');
    expect(colX?.isPiiSuspect).toBe(true);
    expect(colX?.piiReport?.highestMatchType).toBe('credit_card');

    const payload = buildAiPayload(profile);
    expect(payload).not.toContain('Column: "col_x"');
    expect(payload).toContain('col_x (PII Flag)');
    expect(payload).not.toContain('4111111111111111');
  });
});

describe('Dataset PII Validation', () => {
  it('processes multiple columns', () => {
    const results = validateDatasetPii([
      { name: 'email', sampleValues: ['a@b.com', 'c@d.com'] },
      { name: 'amount', sampleValues: ['100', '200'] },
    ]);
    expect(results.length).toBe(2);
    expect(results[0].isPiiLikely).toBe(true);
    expect(results[1].isPiiLikely).toBe(false);
  });
});
