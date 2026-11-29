import { describe, it, expect } from 'vitest';
import { validateOperation, executeOperation, executeStreamingOperation } from '../csv/operations';
import { profileCsvData } from '../csv/profiler';

describe('Phase 6 & Phase 12 Query Operations Engine', () => {
  const headers = ['Category', 'Amount', 'Date'];
  const rows = [
    ['Groceries', '50', '2026-01-01'],
    ['Utilities', '100', '2026-01-02'],
    ['Groceries', '80', '2026-02-03'],
    ['Entertainment', '30', '2026-02-04'],
    ['Groceries', '120', '2025-12-10'],
  ];
  const profile = profileCsvData('expenses.csv', headers, rows, 200);

  it('validates and executes a scalar COUNT operation with Show-the-work metadata', () => {
    const op = { type: 'count' as const };
    const val = validateOperation(op, profile);
    expect(val.valid).toBe(true);

    const res = executeOperation(op, profile, profile.previewRows);
    expect(res.scalarValue).toBe(5);
    expect(res.rowsScanned).toBe(5);
    expect(res.rowsMatched).toBe(5);
    expect(res.exact).toBe(true);
    expect(res.validatedOperation).toEqual(op);
    expect(res.humanReadableQuery).toContain('Count of rows');
  });

  it('validates and executes a scalar SUM operation on numeric column', () => {
    const op = { type: 'sum' as const, targetColumn: 'Amount' };
    const val = validateOperation(op, profile);
    expect(val.valid).toBe(true);

    const res = executeOperation(op, profile, profile.previewRows);
    expect(res.scalarValue).toBe(380); // 50 + 100 + 80 + 30 + 120
  });

  it('validates and executes a GROUP BY with SUM operation', () => {
    const op = {
      type: 'groupBy' as const,
      groupColumn: 'Category',
      aggregate: 'sum' as const,
      targetColumn: 'Amount',
    };
    const val = validateOperation(op, profile);
    expect(val.valid).toBe(true);

    const res = executeOperation(op, profile, profile.previewRows);
    expect(res.resultType).toBe('table');
    expect(res.tableData).toBeDefined();

    const groceries = res.tableData?.find((g) => g.group === 'Groceries');
    expect(groceries?.value).toBe(250); // 50 + 80 + 120
  });

  it('applies single-column equality filter correctly', () => {
    const op = {
      type: 'sum' as const,
      targetColumn: 'Amount',
      filter: { column: 'Category', value: 'Groceries' },
    };
    const res = executeOperation(op, profile, profile.previewRows);
    expect(res.scalarValue).toBe(250);
    expect(res.humanReadableQuery).toContain('where Category = "Groceries"');
  });

  it('rejects sum on non-numeric column', () => {
    const op = { type: 'sum' as const, targetColumn: 'Category' };
    const val = validateOperation(op, profile);
    expect(val.valid).toBe(false);
    expect(val.error).toContain('requires a numeric column');
  });

  it('executes count_distinct both in-memory (exact) and streaming (HLL approximate)', async () => {
    const op = { type: 'count_distinct' as const, targetColumn: 'Category' };
    expect(validateOperation(op, profile).valid).toBe(true);

    const memRes = executeOperation(op, profile, profile.previewRows);
    expect(memRes.scalarValue).toBe(3);
    expect(memRes.exact).toBe(true);

    const csv = ['Category,Amount,Date', ...rows.map((r) => r.join(','))].join('\n');
    const streamRes = await executeStreamingOperation(new Blob([csv], { type: 'text/csv' }), op, profile);
    expect(streamRes.scalarValue).toBe(3);
    expect(streamRes.exact).toBe(false); // HLL marked approximate
  });

  it('executes topN with sortOrder and limit', () => {
    const op = {
      type: 'topN' as const,
      groupColumn: 'Category',
      aggregate: 'sum' as const,
      targetColumn: 'Amount',
      sortOrder: 'desc' as const,
      limit: 2,
    };
    const res = executeOperation(op, profile, profile.previewRows);
    expect(res.tableData?.length).toBe(2);
    expect(res.tableData?.[0]).toEqual({ group: 'Groceries', value: 250 });
    expect(res.tableData?.[1]).toEqual({ group: 'Utilities', value: 100 });
  });

  it('supports up to 3 AND filters with rich operators and rejects >3 filters', () => {
    const validOp = {
      type: 'sum' as const,
      targetColumn: 'Amount',
      filters: [
        { column: 'Category', operator: '=' as const, value: 'Groceries' },
        { column: 'Amount', operator: 'between' as const, value: '60', value2: '130' },
        { column: 'Date', operator: 'contains' as const, value: '2026' },
      ],
    };
    expect(validateOperation(validOp, profile).valid).toBe(true);
    const res = executeOperation(validOp, profile, profile.previewRows);
    expect(res.scalarValue).toBe(80);
    expect(res.rowsMatched).toBe(1);

    const tooManyOp = {
      type: 'count' as const,
      filters: [
        { column: 'Category', operator: '=' as const, value: 'a' },
        { column: 'Category', operator: '!=' as const, value: 'b' },
        { column: 'Amount', operator: '>' as const, value: '0' },
        { column: 'Amount', operator: '<' as const, value: '100' },
      ],
    };
    expect(validateOperation(tooManyOp, profile).valid).toBe(false);
  });

  it('supports dateBucket by month and year', () => {
    const monthOp = {
      type: 'groupBy' as const,
      groupColumn: 'Date',
      aggregate: 'sum' as const,
      targetColumn: 'Amount',
      dateBucket: 'month' as const,
    };
    const monthRes = executeOperation(monthOp, profile, profile.previewRows);
    expect(monthRes.tableData?.find((r) => r.group === '2026-01')?.value).toBe(150);
    expect(monthRes.tableData?.find((r) => r.group === '2026-02')?.value).toBe(110);

    const yearOp = { ...monthOp, dateBucket: 'year' as const };
    const yearRes = executeOperation(yearOp, profile, profile.previewRows);
    expect(yearRes.tableData?.find((r) => r.group === '2026')?.value).toBe(260);
    expect(yearRes.tableData?.find((r) => r.group === '2025')?.value).toBe(120);
  });
});
