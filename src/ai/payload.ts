import type { DatasetProfile } from '../csv/profiler';

export interface PayloadOptions {
  includeTopValues?: boolean;      // default: false (OFF)
  excludedColumns?: string[];       // column names explicitly excluded by user
  excludePiiByDefault?: boolean;    // default: true
}

/**
 * buildAiPayload is the SINGLE, EXCLUSIVE function in the entire application
 * that generates the text payload sent to any AI model (on-device or cloud).
 *
 * PRIVACY GUARANTEES:
 * 1. It NEVER includes raw CSV rows or individual cell records (`previewRows` is never read).
 * 2. It sends only column names, inferred data types, and deterministic statistical aggregates.
 * 3. Top category frequencies are restricted to max 5 items and ONLY if explicitly enabled by user (default OFF).
 * 4. PII-flagged columns are automatically excluded (including findings referencing excluded columns) unless user overrides.
 *
 * TOKEN/BUDGET EFFICIENCY:
 * Uses compact single-line column and finding metadata so moderate-to-wide schemas fit inside
 * Chrome Gemini Nano's local budget (~4,000 chars default) without losing analytical stats.
 */
export function buildAiPayload(profile: DatasetProfile, options: PayloadOptions = {}): string {
  const {
    includeTopValues = false,
    excludedColumns = [],
    excludePiiByDefault = true,
  } = options;

  const excludedSet = new Set(excludedColumns);

  // Filter columns based on user exclusion & PII flags
  const activeColumns = profile.columns.filter((col) => {
    if (excludedSet.has(col.name)) return false;
    if (excludePiiByDefault && col.isPiiSuspect) return false;
    return true;
  });

  const activeColNameSet = new Set(activeColumns.map((c) => c.name));

  const sanitizeHeaderForPrompt = (raw: string): string =>
    raw.replace(/<\/?DATA_SUMMARY>/gi, '[TAG_STRIPPED]').replace(/\r?\n/g, ' ');

  const excludedColNames = profile.columns
    .filter((col) => !activeColumns.includes(col))
    .map((col) => {
      const safeName = sanitizeHeaderForPrompt(col.name);
      return col.isPiiSuspect ? `${safeName} (PII Flag)` : safeName;
    });

  let payload = `<DATA_SUMMARY>\n`;
  payload += `File: ${sanitizeHeaderForPrompt(profile.fileName)} | Total Rows: ${profile.rowCount} | Columns: ${profile.columnCount}`;
  const dupLabel =
    profile.duplicateRowCountExact === false ? `~${profile.duplicateRowCount}` : `${profile.duplicateRowCount}`;
  payload += ` | Duplicates: ${dupLabel}\n`;

  if (excludedColNames.length > 0) {
    payload += `Excluded Columns (Not shared for privacy): ${excludedColNames.join(', ')}\n`;
  }

  payload += `\nColumns (${activeColumns.length}):\n`;

  for (const col of activeColumns) {
    const uniqueLabel = col.uniqueCountExact === false ? `~${col.uniqueCount}` : `${col.uniqueCount}`;
    const missingStr =
      col.missingCount > 0 ? `${col.missingCount} (${col.missingPercentage}%)` : '0%';
    payload += `- Column: "${sanitizeHeaderForPrompt(col.name)}" | ${col.type.toUpperCase()} | unique=${uniqueLabel} | missing=${missingStr}\n`;

    if (col.numericStats) {
      const medLabel = col.numericStats.exact?.median === false ? `~${col.numericStats.median}` : `${col.numericStats.median}`;
      const outLabel =
        col.numericStats.exact?.outliersCount === false
          ? `~${col.numericStats.outliersCount}`
          : `${col.numericStats.outliersCount}`;
      payload += `  Stats: min=${col.numericStats.min}, max=${col.numericStats.max}, mean=${col.numericStats.mean}, median=${medLabel}, outliers_iqr=${outLabel}\n`;
    }

    if (includeTopValues && col.topCategories && col.topCategories.length > 0) {
      const topStr = col.topCategories
        .slice(0, 5)
        .map((c) => `"${c.value}":${c.count}(${c.percentage}%)`)
        .join(', ');
      payload += `  Top: ${topStr}\n`;
    }
  }

  // Only include findings for active (non-excluded / non-PII) columns
  const visibleFindings = (profile.findings || []).filter((f) => {
    if (f.columnName && !activeColNameSet.has(f.columnName)) return false;
    if (f.columnPair && f.columnPair.some((colName) => !activeColNameSet.has(colName))) return false;
    return true;
  });

  if (visibleFindings.length > 0) {
    payload += `\nDeterministic Findings Detected (${visibleFindings.length}):\n`;
    for (const f of visibleFindings) {
      const target = f.columnPair
        ? `"${sanitizeHeaderForPrompt(f.columnPair[0])}" & "${sanitizeHeaderForPrompt(f.columnPair[1])}"`
        : f.columnName
          ? `"${sanitizeHeaderForPrompt(f.columnName)}"`
          : 'dataset';
      const approxStr = f.approximate ? '~' : '';
      payload += `- [${f.severity.toUpperCase()}] ${f.code} on ${target} (n=${approxStr}${f.count})\n`;
    }
  }

  payload += `</DATA_SUMMARY>`;
  return payload;
}
