/**
 * Phase 12: Safe Export Engine Tests
 *
 * Tests streaming redaction: mask, pseudonymize, drop, keep
 * with column-by-column verification on real streamed CSV output,
 * plus Privacy Receipt integration with zero raw cell values.
 */

import { describe, it, expect } from 'vitest';
import Papa from 'papaparse';
import { executeSafeExport, maskValue, pseudonymizeValue, sanitizeCsvFormula } from '../csv/safeExport';
import { generatePrivacyReceipt, getExportLog } from '../lib/privacyReceipt';

describe('Safe Export Redaction Helpers', () => {
  it('masks values correctly', () => {
    expect(maskValue('Alice')).toBe('A•••e');
    expect(maskValue('Bob')).toBe('B•b');
    expect(maskValue('AB')).toBe('••');
    expect(maskValue('A')).toBe('••');
    expect(maskValue('')).toBe('••');
    expect(maskValue('test@example.com')).toBe('t••••••••••••••m');
  });

  it('pseudonymizes consistently within session without leaking original text', () => {
    const p1 = pseudonymizeValue('Alice Johnson', 42);
    const p2 = pseudonymizeValue('Alice Johnson', 42);
    const p3 = pseudonymizeValue('Bob Smith', 42);

    expect(p1).toBe(p2);
    expect(p1).not.toBe(p3);
    expect(p1).not.toContain('Alice');
    expect(p1).not.toContain('Johnson');
    expect(p1).toMatch(/^PSEUDO_[A-F0-9]{8}$/);
  });

  it('neutralizes CSV formula injection attacks starting with =, +, -, @', () => {
    expect(sanitizeCsvFormula("=cmd|' /C calc'!A0")).toBe("'=cmd|' /C calc'!A0");
    expect(sanitizeCsvFormula('@SUM(A1:A10)')).toBe("'@SUM(A1:A10)");
    expect(sanitizeCsvFormula('+12345')).toBe('+12345'); // Pure numeric is preserved
    expect(sanitizeCsvFormula('-50.25')).toBe('-50.25'); // Pure numeric is preserved
    expect(sanitizeCsvFormula('-cmd|test')).toBe("'-cmd|test"); // Non-numeric is neutralized
  });
});

describe('Safe Export End-to-End Stream Redaction (Column-by-Column Verification)', () => {
  it('streams CSV through keep / drop / mask / pseudonymize and verifies output column by column', async () => {
    const csvContent = [
      'id,name,email,amount',
      'U100,Alice,alice@secret.com,500',
      'U200,Bob,bob@secret.com,750',
      'U100,Alice,alice@secret.com,250',
    ].join('\n');

    const blob = new Blob([csvContent], { type: 'text/csv' });
    const chunks: string[] = [];

    const result = await executeSafeExport({
      source: blob,
      fileName: 'customers.csv',
      columns: [
        { columnName: 'id', strategy: 'pseudonymize' },
        { columnName: 'name', strategy: 'mask' },
        { columnName: 'email', strategy: 'drop' },
        { columnName: 'amount', strategy: 'keep' },
      ],
      skipBrowserSave: true,
      onChunkWritten: (chunk) => chunks.push(chunk),
    });

    expect(result.totalRows).toBe(3);
    expect(result.columnsKept).toEqual(['amount']);
    expect(result.columnsDropped).toEqual(['email']);
    expect(result.columnsMasked).toEqual(['name']);
    expect(result.columnsPseudonymized).toEqual(['id']);
    expect(result.pseudonymKeyNote).toContain('NOT cryptographic');

    const fullCsv = chunks.join('');
    const parsed = Papa.parse<string[]>(fullCsv.trim(), { header: false });
    expect(parsed.data.length).toBe(4); // 1 header + 3 rows

    // Header check: email dropped, id & name annotated
    expect(parsed.data[0]).toEqual(['id [PSEUDONYMIZED]', 'name [MASKED]', 'amount']);

    // Column-by-column verification
    const row1 = parsed.data[1];
    const row2 = parsed.data[2];
    const row3 = parsed.data[3];

    // id (pseudonymized): consistent across U100 rows, no raw ID
    expect(row1[0]).toMatch(/^PSEUDO_[A-F0-9]{8}$/);
    expect(row1[0]).toBe(row3[0]);
    expect(row1[0]).not.toBe(row2[0]);

    // name (masked): A•••e and B•b
    expect(row1[1]).toBe('A•••e');
    expect(row2[1]).toBe('B•b');

    // amount (kept): exact numeric values
    expect(row1[2]).toBe('500');
    expect(row2[2]).toBe('750');
    expect(row3[2]).toBe('250');

    // Raw emails and raw names never appear in output
    expect(fullCsv).not.toContain('alice@secret.com');
    expect(fullCsv).not.toContain('bob@secret.com');
    expect(fullCsv).not.toContain('Alice');
    expect(fullCsv).not.toContain('U100');
    expect(fullCsv).not.toContain('U200');

    // Logged in Privacy Receipt without raw cell values
    const exportEntries = getExportLog();
    expect(exportEntries.length).toBeGreaterThan(0);
    const latest = exportEntries[exportEntries.length - 1];
    expect(latest.totalRows).toBe(3);
    expect(latest.columnsDropped).toBe(1);
    expect(latest.columnsMasked).toBe(1);
    expect(latest.columnsPseudonymized).toBe(1);
  });
});

describe('Safe Export Receipt Integration', () => {
  it('receipt includes safeExports and contains zero raw cell values', () => {
    const mockProfile = {
      fileName: 'test.csv',
      fileSizeBytes: 1000,
      rowCount: 10,
      columnCount: 3,
      duplicateRowCount: 0,
      delimiter: ',',
      columns: [
        {
          name: 'Name',
          type: 'text' as const,
          totalCount: 10,
          missingCount: 0,
          missingPercentage: 0,
          uniqueCount: 10,
          isPiiSuspect: true,
          sampleValues: ['Alice', 'Bob'],
        },
      ],
      previewRows: [],
      warnings: [],
    };

    const receipt = generatePrivacyReceipt(mockProfile, false);
    const receiptStr = JSON.stringify(receipt);
    expect(receiptStr).not.toContain('Alice');
    expect(receiptStr).not.toContain('Bob');
    expect(Array.isArray(receipt.safeExports)).toBe(true);
    expect(receipt.zeroDataGuarantee.rawCsvRowsIncluded).toBe(0);
    expect(receipt.zeroDataGuarantee.cellValuesSentToCloud).toBe(0);
  });
});
