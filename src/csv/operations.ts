import type { DatasetProfile } from './profiler';
import { HyperLogLog } from './accumulators';
import Papa from 'papaparse';

export type FilterOperator = '=' | '!=' | '>' | '>=' | '<' | '<=' | 'contains' | 'between';

export interface QueryFilter {
  column: string;
  operator: FilterOperator;
  value: string;
  value2?: string; // used for 'between'
}

export interface QueryOperation {
  type: 'count' | 'count_distinct' | 'sum' | 'mean' | 'min' | 'max' | 'groupBy' | 'topN';
  targetColumn?: string;
  groupColumn?: string;
  aggregate?: 'count' | 'sum' | 'mean';
  /** Legacy single equality filter (kept for backwards compatibility) */
  filter?: {
    column: string;
    value: string;
  };
  /** Up to 3 AND filters with rich operators */
  filters?: QueryFilter[];
  /** For groupBy / topN sorting and truncation */
  sortOrder?: 'asc' | 'desc';
  limit?: number;
  /** Date bucketing when grouping by a date column */
  dateBucket?: 'month' | 'year';
  /** Returned by AI when a question matches multiple candidate columns */
  ambiguousColumns?: string[];
}

export interface OperationResult {
  humanReadableQuery: string;
  resultType: 'scalar' | 'table';
  scalarValue?: number;
  tableData?: Array<{ group: string; value: number }>;
  warning?: string;
  // "Show the work" transparency fields
  validatedOperation?: QueryOperation;
  rowsScanned?: number;
  rowsMatched?: number;
  executionMs?: number;
  exact?: boolean;
  exactNote?: string;
}

export const MAX_GROUP_CARDINALITY = 10000;
export const MAX_FILTERS = 3;
const ALLOWED_OPERATORS = new Set<FilterOperator>(['=', '!=', '>', '>=', '<', '<=', 'contains', 'between']);
const ALLOWED_TYPES = new Set<QueryOperation['type']>(['count', 'count_distinct', 'sum', 'mean', 'min', 'max', 'groupBy', 'topN']);

export function normalizeFilters(op: QueryOperation): QueryFilter[] {
  const list: QueryFilter[] = [];
  if (op.filters && Array.isArray(op.filters)) {
    for (const f of op.filters) {
      list.push({
        column: f.column,
        operator: f.operator || '=',
        value: String(f.value ?? ''),
        value2: f.value2 !== undefined ? String(f.value2) : undefined,
      });
    }
  } else if (op.filter) {
    list.push({
      column: op.filter.column,
      operator: '=',
      value: String(op.filter.value ?? ''),
    });
  }
  return list;
}

export function validateOperation(op: QueryOperation, profile: DatasetProfile): { valid: boolean; error?: string } {
  if (!ALLOWED_TYPES.has(op.type)) {
    return { valid: false, error: `Unsupported operation type: ${op.type}` };
  }

  const colMap = new Map(profile.columns.map((c) => [c.name.toLowerCase(), c]));

  const filters = normalizeFilters(op);
  if (filters.length > MAX_FILTERS) {
    return { valid: false, error: `At most ${MAX_FILTERS} AND filters are allowed.` };
  }

  for (const f of filters) {
    if (!colMap.has((f.column || '').toLowerCase())) {
      return { valid: false, error: `Filter column "${f.column}" does not exist in dataset.` };
    }
    if (!ALLOWED_OPERATORS.has(f.operator)) {
      return { valid: false, error: `Unsupported filter operator "${f.operator}".` };
    }
    if (f.operator === 'between' && (f.value2 === undefined || f.value2 === '')) {
      return { valid: false, error: `Filter operator "between" requires both value and value2.` };
    }
  }

  if (op.type === 'count') {
    return { valid: true };
  }

  if (op.type === 'count_distinct') {
    if (!op.targetColumn) {
      return { valid: false, error: `Operation "count_distinct" requires a targetColumn.` };
    }
    if (!colMap.has(op.targetColumn.toLowerCase())) {
      return { valid: false, error: `Column "${op.targetColumn}" not found in dataset.` };
    }
    return { valid: true };
  }

  if (['sum', 'mean', 'min', 'max'].includes(op.type)) {
    if (!op.targetColumn) {
      return { valid: false, error: `Operation "${op.type}" requires a target numeric column.` };
    }
    const col = colMap.get(op.targetColumn.toLowerCase());
    if (!col) {
      return { valid: false, error: `Column "${op.targetColumn}" not found in dataset.` };
    }
    if (col.type !== 'number') {
      return { valid: false, error: `Column "${op.targetColumn}" is ${col.type}, but ${op.type} requires a numeric column.` };
    }
    return { valid: true };
  }

  if (op.type === 'groupBy' || op.type === 'topN') {
    if (!op.groupColumn) {
      return { valid: false, error: `${op.type} requires a groupColumn.` };
    }
    const grpCol = colMap.get(op.groupColumn.toLowerCase());
    if (!grpCol) {
      return { valid: false, error: `Group column "${op.groupColumn}" not found.` };
    }
    const agg = op.aggregate || 'count';
    if (agg === 'sum' || agg === 'mean') {
      if (!op.targetColumn) {
        return { valid: false, error: `${op.type} with aggregate "${agg}" requires a target numeric column.` };
      }
      const target = colMap.get(op.targetColumn.toLowerCase());
      if (!target || target.type !== 'number') {
        return { valid: false, error: `Target column "${op.targetColumn}" must be numeric for ${agg}.` };
      }
    }
    if (op.limit !== undefined && (typeof op.limit !== 'number' || op.limit < 1 || op.limit > 1000)) {
      return { valid: false, error: `limit must be between 1 and 1000.` };
    }
    if (op.dateBucket && op.dateBucket !== 'month' && op.dateBucket !== 'year') {
      return { valid: false, error: `Unsupported dateBucket "${op.dateBucket}". Use "month" or "year".` };
    }
    return { valid: true };
  }

  return { valid: false, error: `Unsupported operation type: ${op.type}` };
}

function matchesSingleFilter(rawVal: string, f: QueryFilter): boolean {
  const trimmed = String(rawVal ?? '').trim();
  const lower = trimmed.toLowerCase();
  const targetStr = f.value.trim();
  const targetLower = targetStr.toLowerCase();

  switch (f.operator) {
    case '=':
      return lower === targetLower;
    case '!=':
      return lower !== targetLower;
    case 'contains':
      return lower.includes(targetLower);
    case '>':
    case '>=':
    case '<':
    case '<=': {
      const nCell = Number(trimmed);
      const nTarget = Number(targetStr);
      if (!isNaN(nCell) && trimmed !== '' && !isNaN(nTarget) && targetStr !== '') {
        if (f.operator === '>') return nCell > nTarget;
        if (f.operator === '>=') return nCell >= nTarget;
        if (f.operator === '<') return nCell < nTarget;
        return nCell <= nTarget;
      }
      // Lexical / ISO-date fallback comparison
      if (f.operator === '>') return trimmed > targetStr;
      if (f.operator === '>=') return trimmed >= targetStr;
      if (f.operator === '<') return trimmed < targetStr;
      return trimmed <= targetStr;
    }
    case 'between': {
      const target2 = (f.value2 ?? '').trim();
      const nCell = Number(trimmed);
      const nLow = Number(targetStr);
      const nHigh = Number(target2);
      if (!isNaN(nCell) && trimmed !== '' && !isNaN(nLow) && !isNaN(nHigh)) {
        return nCell >= Math.min(nLow, nHigh) && nCell <= Math.max(nLow, nHigh);
      }
      const low = targetStr <= target2 ? targetStr : target2;
      const high = targetStr <= target2 ? target2 : targetStr;
      return trimmed >= low && trimmed <= high;
    }
    default:
      return false;
  }
}

export function formatDateBucket(rawVal: string, bucket?: 'month' | 'year'): string {
  const trimmed = String(rawVal || 'Unknown').trim();
  if (!bucket || !trimmed || trimmed === 'Unknown') return trimmed || 'Unknown';

  // Fast ISO prefix check (YYYY-MM-DD...)
  const isoMatch = trimmed.match(/^(\d{4})[-/.](\d{1,2})/);
  if (isoMatch) {
    const year = isoMatch[1];
    const month = isoMatch[2].padStart(2, '0');
    return bucket === 'year' ? year : `${year}-${month}`;
  }

  const parsed = Date.parse(trimmed);
  if (!isNaN(parsed)) {
    const d = new Date(parsed);
    const year = String(d.getUTCFullYear());
    if (bucket === 'year') return year;
    const month = String(d.getUTCMonth() + 1).padStart(2, '0');
    return `${year}-${month}`;
  }

  return trimmed;
}

function formatFilterSuffix(filters: QueryFilter[]): string {
  if (filters.length === 0) return '';
  const parts = filters.map((f) =>
    f.operator === 'between'
      ? `${f.column} between "${f.value}" and "${f.value2}"`
      : `${f.column} ${f.operator} "${f.value}"`
  );
  return ` where ${parts.join(' AND ')}`;
}

export function canonicalizeOperation(op: QueryOperation, profile: DatasetProfile): QueryOperation {
  const colMap = new Map(profile.columns.map((c) => [c.name.toLowerCase(), c.name]));
  const resolveCol = (name?: string) => (name ? colMap.get(name.toLowerCase()) || name : undefined);

  const normalizedFilters = normalizeFilters(op).map((f) => ({
    ...f,
    column: resolveCol(f.column) || f.column,
  }));

  const clone: QueryOperation = {
    ...op,
    targetColumn: resolveCol(op.targetColumn),
    groupColumn: resolveCol(op.groupColumn),
  };

  if (normalizedFilters.length > 0) {
    clone.filters = normalizedFilters;
    delete clone.filter;
  }

  return clone;
}

/**
 * In-memory operation executor (for small datasets, sample datasets, and fixtures)
 */
export function executeOperation(
  op: QueryOperation,
  profile: DatasetProfile,
  rows: Record<string, string>[]
): OperationResult {
  const start = performance.now();
  const validCheck = validateOperation(op, profile);
  if (!validCheck.valid) {
    throw new Error(validCheck.error || 'Invalid query operation');
  }

  op = canonicalizeOperation(op, profile);
  const filters = normalizeFilters(op);
  const rowsScanned = rows.length;
  const filtered = filters.length === 0
    ? rows
    : rows.filter((r) => filters.every((f) => matchesSingleFilter(String(r[f.column] ?? ''), f)));
  const rowsMatched = filtered.length;
  const filterSuffix = formatFilterSuffix(filters);

  if (op.type === 'count') {
    return {
      humanReadableQuery: `Count of rows${filterSuffix}`,
      resultType: 'scalar',
      scalarValue: rowsMatched,
      validatedOperation: op,
      rowsScanned,
      rowsMatched,
      executionMs: Math.round((performance.now() - start) * 100) / 100,
      exact: true,
      exactNote: 'Exact count over scanned rows',
    };
  }

  if (op.type === 'count_distinct') {
    const target = op.targetColumn!;
    const unique = new Set<string>();
    for (const r of filtered) {
      const val = String(r[target] ?? '').trim();
      if (val !== '') unique.add(val);
    }
    return {
      humanReadableQuery: `Exact distinct count of ${target}${filterSuffix}`,
      resultType: 'scalar',
      scalarValue: unique.size,
      validatedOperation: op,
      rowsScanned,
      rowsMatched,
      executionMs: Math.round((performance.now() - start) * 100) / 100,
      exact: true,
      exactNote: 'Exact distinct count (in-memory Set)',
    };
  }

  if (['sum', 'mean', 'min', 'max'].includes(op.type)) {
    const target = op.targetColumn!;
    const numbers = filtered
      .map((r) => String(r[target] ?? '').trim())
      .filter((s) => s !== '')
      .map(Number)
      .filter((n) => !isNaN(n));

    if (numbers.length === 0) {
      return {
        humanReadableQuery: `${op.type.toUpperCase()} of ${target}${filterSuffix}`,
        resultType: 'scalar',
        scalarValue: 0,
        validatedOperation: op,
        rowsScanned,
        rowsMatched,
        executionMs: Math.round((performance.now() - start) * 100) / 100,
        exact: true,
        exactNote: 'Exact calculation (0 numeric values matched)',
      };
    }

    let val = 0;
    if (op.type === 'sum') val = numbers.reduce((a, b) => a + b, 0);
    if (op.type === 'mean') val = numbers.reduce((a, b) => a + b, 0) / numbers.length;
    if (op.type === 'min') val = Math.min(...numbers);
    if (op.type === 'max') val = Math.max(...numbers);

    return {
      humanReadableQuery: `${op.type.toUpperCase()} of ${target}${filterSuffix}`,
      resultType: 'scalar',
      scalarValue: Math.round(val * 100) / 100,
      validatedOperation: op,
      rowsScanned,
      rowsMatched,
      executionMs: Math.round((performance.now() - start) * 100) / 100,
      exact: true,
      exactNote: 'Exact deterministic calculation',
    };
  }

  if (op.type === 'groupBy' || op.type === 'topN') {
    const grp = op.groupColumn!;
    const agg = op.aggregate || 'count';
    const target = op.targetColumn;
    const sortOrder = op.sortOrder || 'desc';
    const limit = op.type === 'topN' ? (op.limit || 10) : op.limit;

    const groups = new Map<string, { count: number; sum: number }>();

    for (const r of filtered) {
      const rawG = String(r[grp] || 'Unknown').trim();
      const gVal = op.dateBucket ? formatDateBucket(rawG, op.dateBucket) : rawG;
      let entry = groups.get(gVal);
      if (!entry) {
        entry = { count: 0, sum: 0 };
        groups.set(gVal, entry);
      }
      if (agg === 'count') {
        entry.count++;
      } else if (target) {
        const str = String(r[target] ?? '').trim();
        const num = Number(str);
        if (str !== '' && !isNaN(num)) {
          entry.count++;
          entry.sum += num;
        }
      }
    }

    let tableData: Array<{ group: string; value: number }> = [];
    for (const [groupName, entry] of groups.entries()) {
      let finalVal = 0;
      if (agg === 'count') finalVal = entry.count;
      else if (agg === 'sum') finalVal = entry.sum;
      else if (agg === 'mean') finalVal = entry.count > 0 ? entry.sum / entry.count : 0;

      tableData.push({
        group: groupName,
        value: Math.round(finalVal * 100) / 100,
      });
    }

    tableData.sort((a, b) => (sortOrder === 'asc' ? a.value - b.value : b.value - a.value));
    if (limit !== undefined && limit > 0) {
      tableData = tableData.slice(0, limit);
    }

    const bucketNote = op.dateBucket ? ` (${op.dateBucket} bucket)` : '';
    const prefix = op.type === 'topN' ? `Top ${limit} ` : '';

    return {
      humanReadableQuery: `${prefix}${agg.toUpperCase()}${target ? ` of ${target}` : ''} grouped by ${grp}${bucketNote}${filterSuffix}`,
      resultType: 'table',
      tableData,
      validatedOperation: op,
      rowsScanned,
      rowsMatched,
      executionMs: Math.round((performance.now() - start) * 100) / 100,
      exact: true,
      exactNote: 'Exact grouped aggregation',
    };
  }

  throw new Error(`Execution failed: Unknown operation ${op.type}`);
}

/**
 * Single-pass streaming operation executor for large CSV files (up to 500 MB).
 * Enforces bounded memory: O(1) for scalars & count_distinct (HyperLogLog),
 * max 10,000 groups for groupBy / topN.
 */
export function executeStreamingOperation(
  source: File | Blob | string,
  op: QueryOperation,
  profile: DatasetProfile,
  abortSignal?: AbortSignal
): Promise<OperationResult> {
  return new Promise((resolve, reject) => {
    const startTime = performance.now();
    const validCheck = validateOperation(op, profile);
    if (!validCheck.valid) {
      return reject(new Error(validCheck.error || 'Invalid query operation'));
    }

    const filters = normalizeFilters(op);
    const colIndexMap = new Map<string, number>();
    let headersProcessed = false;

    let rowsScanned = 0;
    let matchCount = 0;
    let numericCount = 0;
    let sum = 0;
    let min = Infinity;
    let max = -Infinity;
    const distinctHll = op.type === 'count_distinct' ? new HyperLogLog() : null;

    const groupStats = new Map<string, { count: number; sum: number }>();
    let cardinalityCapped = false;

    let targetIdx = -1;
    let groupIdx = -1;
    const filterIndices: number[] = [];

    Papa.parse<string[]>(source as unknown as File, {
      header: false,
      skipEmptyLines: 'greedy',
      dynamicTyping: false,
      chunkSize: 2 * 1024 * 1024,
      chunk: (results, parser) => {
        if (abortSignal?.aborted) {
          parser.abort();
          reject(new DOMException('Query execution cancelled by user', 'AbortError'));
          return;
        }

        const data = results.data;
        if (!data || data.length === 0) return;

        let startRow = 0;
        if (!headersProcessed) {
          const rawHeaders = data[0];
          rawHeaders.forEach((h, idx) => {
            const clean = (h || '').trim().replace(/^\uFEFF/, '').toLowerCase();
            colIndexMap.set(clean, idx);
          });

          if (op.targetColumn) {
            targetIdx = colIndexMap.get(op.targetColumn.toLowerCase()) ?? -1;
          }
          if (op.groupColumn) {
            groupIdx = colIndexMap.get(op.groupColumn.toLowerCase()) ?? -1;
          }
          for (const f of filters) {
            filterIndices.push(colIndexMap.get(f.column.toLowerCase()) ?? -1);
          }

          headersProcessed = true;
          startRow = 1;
        }

        for (let r = startRow; r < data.length; r++) {
          const row = data[r];
          if (!row || row.length === 0) continue;

          rowsScanned++;

          // Apply up to 3 AND filters
          let passes = true;
          for (let fi = 0; fi < filters.length; fi++) {
            const idx = filterIndices[fi];
            const cellVal = idx >= 0 ? String(row[idx] ?? '') : '';
            if (!matchesSingleFilter(cellVal, filters[fi])) {
              passes = false;
              break;
            }
          }
          if (!passes) continue;

          matchCount++;

          if (op.type === 'count_distinct' && distinctHll && targetIdx >= 0) {
            const val = String(row[targetIdx] ?? '').trim();
            if (val !== '') distinctHll.add(val);
          }

          if (['sum', 'mean', 'min', 'max'].includes(op.type) && targetIdx >= 0) {
            const str = String(row[targetIdx] ?? '').trim();
            const num = Number(str);
            if (str !== '' && !isNaN(num)) {
              numericCount++;
              sum += num;
              if (num < min) min = num;
              if (num > max) max = num;
            }
          }

          if ((op.type === 'groupBy' || op.type === 'topN') && groupIdx >= 0) {
            const rawG = String(row[groupIdx] || 'Unknown').trim();
            const grp = op.dateBucket ? formatDateBucket(rawG, op.dateBucket) : rawG;
            let entry = groupStats.get(grp);
            if (!entry) {
              if (groupStats.size >= MAX_GROUP_CARDINALITY) {
                cardinalityCapped = true;
                continue;
              }
              entry = { count: 0, sum: 0 };
              groupStats.set(grp, entry);
            }

            const agg = op.aggregate || 'count';
            if (agg === 'count') {
              entry.count++;
            } else if (targetIdx >= 0) {
              const str = String(row[targetIdx] ?? '').trim();
              const num = Number(str);
              if (str !== '' && !isNaN(num)) {
                entry.count++;
                entry.sum += num;
              }
            }
          }
        }
      },
      complete: () => {
        if (abortSignal?.aborted) {
          return reject(new DOMException('Query execution cancelled by user', 'AbortError'));
        }

        const executionMs = Math.round((performance.now() - startTime) * 100) / 100;
        const filterSuffix = formatFilterSuffix(filters);

        if (op.type === 'count') {
          return resolve({
            humanReadableQuery: `Count of rows${filterSuffix}`,
            resultType: 'scalar',
            scalarValue: matchCount,
            validatedOperation: op,
            rowsScanned,
            rowsMatched: matchCount,
            executionMs,
            exact: true,
            exactNote: 'Exact streaming count',
          });
        }

        if (op.type === 'count_distinct') {
          return resolve({
            humanReadableQuery: `Approximate distinct count of ${op.targetColumn}${filterSuffix}`,
            resultType: 'scalar',
            scalarValue: distinctHll ? distinctHll.count() : 0,
            validatedOperation: op,
            rowsScanned,
            rowsMatched: matchCount,
            executionMs,
            exact: false,
            exactNote: 'Approximate via HyperLogLog (1024 registers, ~3.25% standard error)',
          });
        }

        if (['sum', 'mean', 'min', 'max'].includes(op.type)) {
          let finalVal = 0;
          if (numericCount > 0) {
            if (op.type === 'sum') finalVal = sum;
            if (op.type === 'mean') finalVal = sum / numericCount;
            if (op.type === 'min') finalVal = min === Infinity ? 0 : min;
            if (op.type === 'max') finalVal = max === -Infinity ? 0 : max;
          }

          return resolve({
            humanReadableQuery: `${op.type.toUpperCase()} of ${op.targetColumn}${filterSuffix}`,
            resultType: 'scalar',
            scalarValue: Math.round(finalVal * 100) / 100,
            validatedOperation: op,
            rowsScanned,
            rowsMatched: matchCount,
            executionMs,
            exact: true,
            exactNote: 'Exact single-pass streaming calculation',
          });
        }

        if (op.type === 'groupBy' || op.type === 'topN') {
          const agg = op.aggregate || 'count';
          const sortOrder = op.sortOrder || 'desc';
          const limit = op.type === 'topN' ? (op.limit || 10) : op.limit;

          let tableData: Array<{ group: string; value: number }> = [];
          for (const [groupName, entry] of groupStats.entries()) {
            let val = 0;
            if (agg === 'count') val = entry.count;
            if (agg === 'sum') val = entry.sum;
            if (agg === 'mean') val = entry.count > 0 ? entry.sum / entry.count : 0;

            tableData.push({
              group: groupName,
              value: Math.round(val * 100) / 100,
            });
          }

          tableData.sort((a, b) => (sortOrder === 'asc' ? a.value - b.value : b.value - a.value));
          if (limit !== undefined && limit > 0) {
            tableData = tableData.slice(0, limit);
          }

          const warning = cardinalityCapped
            ? `Cardinality limit exceeded (${MAX_GROUP_CARDINALITY.toLocaleString()} groups). Displaying top groups.`
            : undefined;

          const bucketNote = op.dateBucket ? ` (${op.dateBucket} bucket)` : '';
          const prefix = op.type === 'topN' ? `Top ${limit} ` : '';

          return resolve({
            humanReadableQuery: `${prefix}${agg.toUpperCase()}${op.targetColumn ? ` of ${op.targetColumn}` : ''} grouped by ${op.groupColumn}${bucketNote}${filterSuffix}`,
            resultType: 'table',
            tableData,
            warning,
            validatedOperation: op,
            rowsScanned,
            rowsMatched: matchCount,
            executionMs,
            exact: !cardinalityCapped,
            exactNote: cardinalityCapped
              ? `Approximate: group cardinality exceeded ${MAX_GROUP_CARDINALITY.toLocaleString()} cap`
              : 'Exact single-pass streaming aggregation',
          });
        }

        reject(new Error(`Unsupported operation ${op.type}`));
      },
      error: (err) => {
        reject(new Error(`Streaming execution failed: ${err.message}`));
      },
    });
  });
}
