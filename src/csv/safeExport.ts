/**
 * Safe Export: Stream-in, stream-out CSV redaction engine.
 *
 * Per-column strategies: keep | drop | mask | pseudonymize
 * - Mask: replaces inner characters with '•', keeping first/last char (or '••' for <= 2 chars)
 * - Pseudonymize: keyed non-cryptographic hash (MurmurHash3 with per-session random key).
 *   Honestly labeled as "not cryptographic" — consistent within a session so joins still work,
 *   but NOT suitable for formal anonymization compliance.
 *
 * Writes output via File System Access API streaming writer when available (Chrome 86+),
 * calling showSaveFilePicker() before streaming and writing chunk-by-chunk with backpressure
 * (parser.pause()/resume()) so memory stays O(chunk).
 * Falls back to a size-limited Blob download (capped at 100 MB) with a clear notice when FSAPI
 * is unavailable (e.g., Firefox, Safari, or non-secure context).
 */

import Papa from 'papaparse';
import { murmurHash3 } from './accumulators';
import { logExportToReceipt } from '../lib/privacyReceipt';

export type RedactionStrategy = 'keep' | 'drop' | 'mask' | 'pseudonymize';

export interface ColumnRedactionConfig {
  columnName: string;
  strategy: RedactionStrategy;
}

export interface SafeExportOptions {
  source: File | Blob;
  fileName: string;
  columns: ColumnRedactionConfig[];
  onProgress?: (progress: SafeExportProgress) => void;
  abortSignal?: AbortSignal;
  /** Optional test hook to inspect streamed CSV chunks without triggering browser file dialogs */
  onChunkWritten?: (csvChunk: string) => void;
  /** Disable browser download/FSAPI side effects in unit tests */
  skipBrowserSave?: boolean;
}

export interface SafeExportProgress {
  rowsProcessed: number;
  bytesRead: number;
  totalBytes: number;
  percent: number;
  phase: 'processing' | 'writing' | 'complete';
}

export interface SafeExportResult {
  outputFileName: string;
  totalRows: number;
  outputBytes: number;
  writerMode: 'fsapi-streaming' | 'blob-fallback' | 'stream-callback';
  writerNote: string;
  columnsKept: string[];
  columnsDropped: string[];
  columnsMasked: string[];
  columnsPseudonymized: string[];
  pseudonymKeyNote: string;
}

export const BLOB_FALLBACK_MAX_BYTES = 100 * 1024 * 1024; // 100 MB hard cap for in-memory Blob fallback

// Generate a per-session random seed for pseudonymization
const SESSION_PSEUDO_SEED = Math.floor(Math.random() * 0x7FFFFFFF) || 1;

export function maskValue(val: string): string {
  if (!val || val.length <= 2) return '••';
  return val[0] + '•'.repeat(val.length - 2) + val[val.length - 1];
}

export function pseudonymizeValue(val: string, seed = SESSION_PSEUDO_SEED): string {
  if (!val || val.trim() === '') return '';
  const hash = murmurHash3(val, seed);
  return `PSEUDO_${hash.toString(16).toUpperCase().padStart(8, '0')}`;
}

export function sanitizeCsvFormula(val: string): string {
  if (!val || typeof val !== 'string') return val;
  const trimmed = val.trimStart();
  const first = trimmed[0];
  if (first === '=' || first === '@' || first === '+' || first === '-') {
    // Safe purely numeric values (e.g. -50, +12.5) are preserved without modification
    if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed.trimEnd())) {
      return val;
    }
    return `'${val}`;
  }
  return val;
}

export function applyRedaction(val: string, strategy: RedactionStrategy, seed = SESSION_PSEUDO_SEED): string {
  switch (strategy) {
    case 'keep':
      return sanitizeCsvFormula(val);
    case 'mask':
      return sanitizeCsvFormula(maskValue(val));
    case 'pseudonymize':
      return pseudonymizeValue(val, seed);
    case 'drop':
      return '';
    default:
      return sanitizeCsvFormula(val);
  }
}

interface WritableStreamLike {
  write: (data: string) => Promise<void>;
  close: () => Promise<void>;
  abort: () => Promise<void>;
}

/**
 * Stream-in, stream-out CSV safe export with bounded memory.
 */
export async function executeSafeExport(options: SafeExportOptions): Promise<SafeExportResult> {
  const { source, fileName, columns, onProgress, abortSignal, onChunkWritten, skipBrowserSave } = options;

  const strategyMap = new Map<string, RedactionStrategy>();
  for (const col of columns) {
    strategyMap.set(col.columnName.toLowerCase(), col.strategy);
  }

  const columnsKept: string[] = [];
  const columnsDropped: string[] = [];
  const columnsMasked: string[] = [];
  const columnsPseudonymized: string[] = [];

  for (const col of columns) {
    switch (col.strategy) {
      case 'keep': columnsKept.push(col.columnName); break;
      case 'drop': columnsDropped.push(col.columnName); break;
      case 'mask': columnsMasked.push(col.columnName); break;
      case 'pseudonymize': columnsPseudonymized.push(col.columnName); break;
    }
  }

  const outputFileName = generateOutputFileName(fileName);

  // Try opening File System Access API streaming writer BEFORE parsing (preserves user activation)
  let fsWritable: WritableStreamLike | null = null;
  let writerMode: SafeExportResult['writerMode'] = skipBrowserSave ? 'stream-callback' : 'blob-fallback';

  if (!skipBrowserSave && typeof window !== 'undefined' && 'showSaveFilePicker' in window) {
    try {
      const fileHandle = await (window as unknown as {
        showSaveFilePicker: (opts: unknown) => Promise<{ createWritable: () => Promise<WritableStreamLike> }>;
      }).showSaveFilePicker({
        suggestedName: outputFileName,
        types: [{ description: 'CSV Files', accept: { 'text/csv': ['.csv'] } }],
      });
      fsWritable = await fileHandle.createWritable();
      writerMode = 'fsapi-streaming';
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new DOMException('File save cancelled by user', 'AbortError');
      }
      // Fallback to size-limited Blob download if FSAPI fails (e.g. iframe / blocked)
      fsWritable = null;
    }
  }

  // If falling back to Blob in-memory download, check input size against cap up front
  if (writerMode === 'blob-fallback' && source.size > BLOB_FALLBACK_MAX_BYTES) {
    throw new Error(
      `File exceeds the 100 MB Blob fallback limit (${(source.size / (1024 * 1024)).toFixed(1)} MB) and the File System Access API streaming writer is unavailable in this browser. Please use Chrome/Edge over HTTPS or localhost for large Safe Exports.`
    );
  }

  return new Promise<SafeExportResult>((resolve, reject) => {
    let headers: string[] = [];
    let isHeaderProcessed = false;
    let totalRows = 0;
    let outputBytes = 0;
    const blobChunks: string[] = [];
    let failed = false;

    const includedIndices: number[] = [];
    const includedStrategies: RedactionStrategy[] = [];
    const includedHeaders: string[] = [];

    const failAndCleanup = async (err: unknown) => {
      if (failed) return;
      failed = true;
      if (fsWritable) {
        try {
          await fsWritable.abort();
        } catch {
          // ignore cleanup error
        }
      }
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    Papa.parse<string[]>(source as unknown as File, {
      header: false,
      skipEmptyLines: 'greedy',
      dynamicTyping: false,
      chunkSize: 2 * 1024 * 1024,
      chunk: async (results, parser) => {
        if (failed) return;
        if (abortSignal?.aborted) {
          parser.abort();
          await failAndCleanup(new DOMException('Export cancelled by user', 'AbortError'));
          return;
        }

        const data = results.data;
        if (!data || data.length === 0) return;

        const chunkRowsToUnparse: string[][] = [];
        let startRow = 0;

        if (!isHeaderProcessed) {
          headers = data[0].map((h) => (h || '').trim().replace(/^\uFEFF/, ''));

          for (let i = 0; i < headers.length; i++) {
            const strategy = strategyMap.get(headers[i].toLowerCase()) || 'keep';
            if (strategy !== 'drop') {
              includedIndices.push(i);
              includedStrategies.push(strategy);
              includedHeaders.push(headers[i]);
            }
          }

          const outputHeader = includedHeaders.map((h, idx) => {
            const strat = includedStrategies[idx];
            if (strat === 'mask') return `${h} [MASKED]`;
            if (strat === 'pseudonymize') return `${h} [PSEUDONYMIZED]`;
            return h;
          });
          chunkRowsToUnparse.push(outputHeader);
          isHeaderProcessed = true;
          startRow = 1;
        }

        for (let r = startRow; r < data.length; r++) {
          const row = data[r];
          if (!row || row.length === 0) continue;

          totalRows++;
          const outputRow: string[] = [];
          for (let i = 0; i < includedIndices.length; i++) {
            const srcIdx = includedIndices[i];
            const val = srcIdx < row.length ? String(row[srcIdx] ?? '') : '';
            outputRow.push(applyRedaction(val, includedStrategies[i]));
          }
          chunkRowsToUnparse.push(outputRow);
        }

        if (chunkRowsToUnparse.length > 0) {
          const chunkCsv = Papa.unparse(chunkRowsToUnparse) + '\n';
          outputBytes += chunkCsv.length;

          if (onChunkWritten) {
            onChunkWritten(chunkCsv);
          }

          if (fsWritable) {
            parser.pause();
            try {
              await fsWritable.write(chunkCsv);
              parser.resume();
            } catch (writeErr) {
              parser.abort();
              await failAndCleanup(writeErr);
              return;
            }
          } else if (writerMode === 'blob-fallback') {
            if (outputBytes > BLOB_FALLBACK_MAX_BYTES) {
              parser.abort();
              await failAndCleanup(
                new Error('Redacted output exceeded 100 MB Blob fallback cap. Use Chrome/Edge File System Access API for larger files.')
              );
              return;
            }
            blobChunks.push(chunkCsv);
          }
        }

        if (onProgress) {
          const bytesRead = Math.min(source.size, results.meta.cursor || 0);
          onProgress({
            rowsProcessed: totalRows,
            bytesRead,
            totalBytes: source.size,
            percent: source.size > 0 ? Math.min(100, Math.round((bytesRead / source.size) * 100)) : 100,
            phase: 'processing',
          });
        }
      },
      complete: async () => {
        if (failed) return;
        if (abortSignal?.aborted) {
          await failAndCleanup(new DOMException('Export cancelled by user', 'AbortError'));
          return;
        }

        onProgress?.({
          rowsProcessed: totalRows,
          bytesRead: source.size,
          totalBytes: source.size,
          percent: 100,
          phase: 'writing',
        });

        try {
          if (fsWritable) {
            await fsWritable.close();
          } else if (writerMode === 'blob-fallback' && !skipBrowserSave) {
            const blob = new Blob(blobChunks, { type: 'text/csv;charset=utf-8' });
            downloadBlob(blob, outputFileName);
          }
        } catch (err) {
          await failAndCleanup(err);
          return;
        }

        logExportToReceipt({
          outputFileName,
          totalRows,
          columnsKept: columnsKept.length,
          columnsDropped: columnsDropped.length,
          columnsMasked: columnsMasked.length,
          columnsPseudonymized: columnsPseudonymized.length,
          writerMode,
        });

        onProgress?.({
          rowsProcessed: totalRows,
          bytesRead: source.size,
          totalBytes: source.size,
          percent: 100,
          phase: 'complete',
        });

        const writerNote =
          writerMode === 'fsapi-streaming'
            ? 'Written directly to disk chunk-by-chunk via File System Access API streaming writer (bounded O(1) memory).'
            : writerMode === 'blob-fallback'
            ? 'Written via size-limited Blob fallback (100 MB max). File System Access API streaming writer was unavailable.'
            : 'Streamed via callback (test mode).';

        resolve({
          outputFileName,
          totalRows,
          outputBytes,
          writerMode,
          writerNote,
          columnsKept,
          columnsDropped,
          columnsMasked,
          columnsPseudonymized,
          pseudonymKeyNote:
            'Pseudonymization uses MurmurHash3 with a per-session random seed. ' +
            'This is NOT cryptographic. Consistent within session for join integrity, ' +
            'but values change across sessions.',
        });
      },
      error: async (err) => {
        await failAndCleanup(new Error(`Safe export streaming failed: ${err.message}`));
      },
    });
  });
}

function generateOutputFileName(originalName: string): string {
  const baseName = originalName.replace(/\.csv$/i, '');
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return `${baseName}_safe_export_${timestamp}.csv`;
}

function downloadBlob(blob: Blob, fileName: string): void {
  if (typeof document === 'undefined') return;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
