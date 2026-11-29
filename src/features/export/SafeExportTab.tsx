import { useState, useRef } from 'react';
import type { DatasetProfile } from '../../csv/profiler';
import { executeSafeExport, type ColumnRedactionConfig, type RedactionStrategy, type SafeExportProgress, type SafeExportResult } from '../../csv/safeExport';
import { validateDatasetPii, type ColumnPiiReport } from '../../csv/checksumValidators';

interface SafeExportTabProps {
  profile: DatasetProfile;
  sourceFile: File | Blob | null;
}

export function SafeExportTab({ profile, sourceFile }: SafeExportTabProps) {
  const [columnConfigs, setColumnConfigs] = useState<ColumnRedactionConfig[]>(() =>
    profile.columns.map((col) => ({
      columnName: col.name,
      strategy: col.isPiiSuspect ? 'mask' as RedactionStrategy : 'keep' as RedactionStrategy,
    }))
  );
  const [isExporting, setIsExporting] = useState(false);
  const [progress, setProgress] = useState<SafeExportProgress | null>(null);
  const [result, setResult] = useState<SafeExportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [piiReports, setPiiReports] = useState<ColumnPiiReport[] | null>(null);
  const [showPiiScan, setShowPiiScan] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const updateStrategy = (colName: string, strategy: RedactionStrategy) => {
    setColumnConfigs((prev) =>
      prev.map((c) => (c.columnName === colName ? { ...c, strategy } : c))
    );
  };

  const handleBulkAction = (strategy: RedactionStrategy) => {
    setColumnConfigs((prev) => prev.map((c) => ({ ...c, strategy })));
  };

  const handlePiiScan = () => {
    const reports = validateDatasetPii(
      profile.columns.map((col) => ({ name: col.name, sampleValues: col.sampleValues }))
    );
    setPiiReports(reports);
    setShowPiiScan(true);

    // Auto-apply mask to PII-likely columns
    setColumnConfigs((prev) =>
      prev.map((c) => {
        const report = reports.find((r) => r.columnName === c.columnName);
        if (report?.isPiiLikely) {
          return { ...c, strategy: 'mask' };
        }
        return c;
      })
    );
  };

  const handleExport = async () => {
    if (!sourceFile) {
      setError('No source file available. Please re-upload your CSV file.');
      return;
    }

    setIsExporting(true);
    setError(null);
    setResult(null);
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const exportResult = await executeSafeExport({
        source: sourceFile as File | Blob,
        fileName: profile.fileName,
        columns: columnConfigs,
        onProgress: setProgress,
        abortSignal: controller.signal,
      });
      setResult(exportResult);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        setError('Export was cancelled.');
      } else {
        setError(err instanceof Error ? err.message : 'Export failed.');
      }
    } finally {
      setIsExporting(false);
      setProgress(null);
      abortRef.current = null;
    }
  };

  const handleCancel = () => {
    abortRef.current?.abort();
  };

  const keptCount = columnConfigs.filter((c) => c.strategy === 'keep').length;
  const droppedCount = columnConfigs.filter((c) => c.strategy === 'drop').length;
  const maskedCount = columnConfigs.filter((c) => c.strategy === 'mask').length;
  const pseudoCount = columnConfigs.filter((c) => c.strategy === 'pseudonymize').length;

  return (
    <div className="w-full space-y-6 text-left">
      {/* Header Banner */}
      <div className="bg-gradient-to-r from-slate-900 via-emerald-950 to-slate-900 border border-slate-700 rounded-3xl p-6 text-white shadow-xl">
        <div className="flex items-center space-x-2">
          <span className="text-xl">🛡️</span>
          <h2 className="text-lg font-bold tracking-tight">Share Safely — Streaming CSV Redaction</h2>
          <span className="text-[10px] font-mono px-2.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 font-bold">
            Zero Raw Rows Retained
          </span>
        </div>
        <p className="text-xs text-slate-300 mt-1 max-w-2xl leading-relaxed">
          Configure per-column redaction, then export a cleaned version of your CSV. The file is streamed
          row-by-row with bounded memory — no raw data is stored. Pseudonymization uses a non-cryptographic
          keyed hash (MurmurHash3), honestly labeled.
        </p>
      </div>

      {/* PII Scan Button & Summary Stats */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={handlePiiScan}
            className="px-4 py-2 rounded-xl text-xs font-bold bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 transition-all cursor-pointer"
          >
            🔍 Scan for PII (Checksum Validators)
          </button>
          <div className="flex items-center gap-2 text-[11px] text-slate-500">
            <span className="px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 font-semibold">
              Keep: {keptCount}
            </span>
            <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-200 font-semibold">
              Drop: {droppedCount}
            </span>
            <span className="px-2 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200 font-semibold">
              Mask: {maskedCount}
            </span>
            <span className="px-2 py-0.5 rounded bg-purple-50 text-purple-700 border border-purple-200 font-semibold">
              Pseudo: {pseudoCount}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => handleBulkAction('keep')}
            className="px-2.5 py-1 text-[11px] font-semibold text-slate-600 bg-slate-100 hover:bg-slate-200 rounded border border-slate-300 cursor-pointer"
          >
            All Keep
          </button>
          <button
            type="button"
            onClick={() => handleBulkAction('mask')}
            className="px-2.5 py-1 text-[11px] font-semibold text-amber-700 bg-amber-50 hover:bg-amber-100 rounded border border-amber-200 cursor-pointer"
          >
            All Mask
          </button>
          <button
            type="button"
            onClick={() => handleBulkAction('drop')}
            className="px-2.5 py-1 text-[11px] font-semibold text-rose-700 bg-rose-50 hover:bg-rose-100 rounded border border-rose-200 cursor-pointer"
          >
            All Drop
          </button>
        </div>
      </div>

      {/* PII Scan Results */}
      {showPiiScan && piiReports && (
        <div className="bg-amber-50 border border-amber-200 rounded-2xl p-4 space-y-2">
          <div className="flex items-center gap-2 text-sm font-bold text-amber-900">
            <span>🔍</span>
            <span>Checksum-Based PII Detection Results</span>
          </div>
          <p className="text-[11px] text-amber-800">
            Validators: Luhn (cards), Verhoeff (Aadhaar-style), PAN format, IBAN mod-97, Email, Phone, IPv4.
            Values are never reported — only match rates.
          </p>
          <div className="space-y-1 mt-2">
            {piiReports.filter((r) => r.detections.length > 0).length === 0 ? (
              <p className="text-xs text-amber-700 italic">No PII patterns detected via checksum validation.</p>
            ) : (
              piiReports
                .filter((r) => r.detections.length > 0)
                .map((report) => (
                  <div
                    key={report.columnName}
                    className={`flex items-center justify-between px-3 py-2 rounded-lg text-xs ${
                      report.isPiiLikely
                        ? 'bg-rose-50 border border-rose-200 text-rose-800'
                        : 'bg-white border border-slate-200 text-slate-700'
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      <span className="font-bold">{report.columnName}</span>
                      {report.isPiiLikely && (
                        <span className="px-1.5 py-0.5 rounded bg-rose-100 text-rose-700 text-[10px] font-bold">
                          PII LIKELY
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 text-[11px]">
                      {report.detections.map((d) => (
                        <span
                          key={d.piiType}
                          className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200"
                        >
                          {d.label}: {Math.round(d.matchRate * 100)}%
                        </span>
                      ))}
                    </div>
                  </div>
                ))
            )}
          </div>
        </div>
      )}

      {/* Column Redaction Configuration Table */}
      <div className="bg-white border border-slate-200 rounded-2xl shadow-xs overflow-hidden">
        <div className="p-4 border-b border-slate-200 flex items-center justify-between">
          <h3 className="text-sm font-bold text-slate-900">Per-Column Redaction Strategy</h3>
          <span className="text-xs text-slate-500 font-mono">{profile.columnCount} columns</span>
        </div>

        <div className="overflow-x-auto max-h-[400px] overflow-y-auto">
          <table className="w-full text-xs text-left">
            <thead className="bg-slate-50 text-slate-600 font-semibold border-b border-slate-200 sticky top-0">
              <tr>
                <th className="py-2.5 px-4">Column</th>
                <th className="py-2.5 px-4">Type</th>
                <th className="py-2.5 px-4">PII Flag</th>
                <th className="py-2.5 px-4">Sample</th>
                <th className="py-2.5 px-4">Strategy</th>
                <th className="py-2.5 px-4">Preview</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-[11px]">
              {profile.columns.map((col) => {
                const config = columnConfigs.find((c) => c.columnName === col.name);
                const strategy = config?.strategy || 'keep';
                const sampleVal = col.sampleValues[0] || '';

                let previewVal = sampleVal;
                if (strategy === 'mask') {
                  previewVal = sampleVal.length <= 2 ? '••' : sampleVal[0] + '•'.repeat(sampleVal.length - 2) + sampleVal[sampleVal.length - 1];
                } else if (strategy === 'pseudonymize') {
                  previewVal = 'PSEUDO_A1B2C3D4';
                } else if (strategy === 'drop') {
                  previewVal = '—';
                }

                return (
                  <tr key={col.name} className="hover:bg-slate-50/70">
                    <td className="py-2.5 px-4 font-semibold text-slate-900">{col.name}</td>
                    <td className="py-2.5 px-4">
                      <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 text-[10px] uppercase">
                        {col.type}
                      </span>
                    </td>
                    <td className="py-2.5 px-4">
                      {col.isPiiSuspect ? (
                        <span className="px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 text-[10px] font-bold border border-rose-200">
                          ⚠ PII
                        </span>
                      ) : (
                        <span className="text-slate-400">—</span>
                      )}
                    </td>
                    <td className="py-2.5 px-4 text-slate-500 font-mono truncate max-w-[120px]" title={sampleVal}>
                      {sampleVal || '—'}
                    </td>
                    <td className="py-2.5 px-4">
                      <select
                        value={strategy}
                        onChange={(e) => updateStrategy(col.name, e.target.value as RedactionStrategy)}
                        className={`px-2 py-1 rounded-lg text-[11px] font-semibold border cursor-pointer ${
                          strategy === 'keep'
                            ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                            : strategy === 'drop'
                            ? 'bg-rose-50 text-rose-700 border-rose-200'
                            : strategy === 'mask'
                            ? 'bg-amber-50 text-amber-700 border-amber-200'
                            : 'bg-purple-50 text-purple-700 border-purple-200'
                        }`}
                      >
                        <option value="keep">✓ Keep</option>
                        <option value="drop">✕ Drop</option>
                        <option value="mask">● Mask</option>
                        <option value="pseudonymize">⟐ Pseudonymize</option>
                      </select>
                    </td>
                    <td className="py-2.5 px-4 font-mono text-slate-500 truncate max-w-[120px]" title={previewVal}>
                      {previewVal}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Pseudonymization Disclaimer */}
      <div className="bg-slate-50 border border-slate-200 rounded-xl p-3 text-[11px] text-slate-600 space-y-1">
        <div className="font-bold flex items-center gap-1">
          <span>ℹ️</span>
          <span>Pseudonymization is NOT cryptographic</span>
        </div>
        <p>
          Uses MurmurHash3 with a per-session random seed. Consistent within this session so joins still work,
          but values change across sessions. Not suitable for formal anonymization compliance.
        </p>
      </div>

      {/* Export Button & Progress */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleExport}
            disabled={isExporting || !sourceFile}
            className="px-6 py-3 bg-emerald-600 hover:bg-emerald-700 active:scale-95 text-white font-bold text-sm rounded-xl shadow-md disabled:opacity-50 transition-all cursor-pointer"
          >
            {isExporting ? '⏳ Exporting...' : '📥 Export Safely'}
          </button>

          {isExporting && (
            <button
              type="button"
              onClick={handleCancel}
              className="px-3.5 py-2.5 bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 rounded-xl text-xs font-semibold cursor-pointer"
            >
              ⏹ Cancel
            </button>
          )}
        </div>

        {!sourceFile && (
          <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
            ⚠️ Source file reference lost. Please re-upload the CSV to enable safe export.
          </p>
        )}
      </div>

      {/* Progress Bar */}
      {progress && (
        <div className="bg-white border border-slate-200 rounded-2xl p-4 shadow-xs space-y-2">
          <div className="flex items-center justify-between text-xs text-slate-600">
            <span className="font-semibold">
              {progress.phase === 'processing' ? 'Processing rows...' :
               progress.phase === 'writing' ? 'Writing output file...' : '✓ Complete'}
            </span>
            <span className="font-mono">{progress.rowsProcessed.toLocaleString()} rows • {progress.percent}%</span>
          </div>
          <div className="w-full bg-slate-100 rounded-full h-2 overflow-hidden">
            <div
              className="h-full bg-emerald-500 rounded-full transition-all duration-200"
              style={{ width: `${progress.percent}%` }}
            />
          </div>
        </div>
      )}

      {/* Error */}
      {error && (
        <div className="p-4 bg-rose-50 border border-rose-200 rounded-2xl text-xs text-rose-800">
          <span className="font-bold">Export Error:</span> {error}
        </div>
      )}

      {/* Export Result Report */}
      {result && (
        <div className="bg-emerald-50 border border-emerald-200 rounded-2xl p-5 shadow-xs space-y-3">
          <div className="flex items-center gap-2">
            <span className="text-lg">✅</span>
            <h3 className="text-sm font-bold text-emerald-900">Safe Export Complete</h3>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
            <div className="p-3 bg-white rounded-xl border border-emerald-100">
              <div className="font-bold text-slate-500 text-[10px] uppercase">Output File</div>
              <div className="font-mono text-slate-800 mt-0.5 truncate text-[11px]" title={result.outputFileName}>
                {result.outputFileName}
              </div>
            </div>
            <div className="p-3 bg-white rounded-xl border border-emerald-100">
              <div className="font-bold text-slate-500 text-[10px] uppercase">Rows Exported</div>
              <div className="text-lg font-black text-emerald-700 mt-0.5">{result.totalRows.toLocaleString()}</div>
            </div>
            <div className="p-3 bg-white rounded-xl border border-emerald-100">
              <div className="font-bold text-slate-500 text-[10px] uppercase">Columns Kept</div>
              <div className="text-lg font-black text-emerald-700 mt-0.5">{result.columnsKept.length}</div>
            </div>
            <div className="p-3 bg-white rounded-xl border border-emerald-100">
              <div className="font-bold text-slate-500 text-[10px] uppercase">Columns Redacted</div>
              <div className="text-lg font-black text-amber-700 mt-0.5">
                {result.columnsDropped.length + result.columnsMasked.length + result.columnsPseudonymized.length}
              </div>
            </div>
          </div>

          {/* Before/After Column Report */}
          <div className="bg-white border border-emerald-100 rounded-xl overflow-hidden">
            <div className="p-3 border-b border-emerald-100">
              <h4 className="text-xs font-bold text-slate-900">Column-by-Column Redaction Report</h4>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-[11px] text-left">
                <thead className="bg-slate-50 text-slate-600 font-semibold border-b border-slate-200">
                  <tr>
                    <th className="py-2 px-3">Column</th>
                    <th className="py-2 px-3">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {columnConfigs.map((col) => (
                    <tr key={col.columnName} className="hover:bg-slate-50/70">
                      <td className="py-1.5 px-3 font-semibold text-slate-900">{col.columnName}</td>
                      <td className="py-1.5 px-3">
                        <span
                          className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                            col.strategy === 'keep'
                              ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                              : col.strategy === 'drop'
                              ? 'bg-rose-50 text-rose-700 border border-rose-200'
                              : col.strategy === 'mask'
                              ? 'bg-amber-50 text-amber-700 border border-amber-200'
                              : 'bg-purple-50 text-purple-700 border border-purple-200'
                          }`}
                        >
                          {col.strategy.toUpperCase()}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <p className="text-[11px] text-emerald-800">
            <strong>Writer:</strong> {result.writerNote}
          </p>
          <p className="text-[11px] text-emerald-800 italic">
            {result.pseudonymKeyNote}
          </p>
        </div>
      )}
    </div>
  );
}
