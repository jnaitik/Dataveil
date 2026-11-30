import { useState, useRef, useEffect } from 'react';
import type { DatasetProfile } from '../../csv/profiler';
import {
  executeOperation,
  executeStreamingOperation,
  validateOperation,
  canonicalizeOperation,
  type QueryOperation,
  type OperationResult,
} from '../../csv/operations';
import { buildAiPayload, type PayloadOptions } from '../../ai/payload';
import { executeHybridAiTask } from '../../ai/hybridRunner';
import { InferenceMode } from '../../ai/aiClient';
import { extractJsonFromAiResponse } from '../../ai/schemas';
import { mapAIError, type DataveilError } from '../../ai/errors';
import { SourceLabel, type InferenceSource } from '../../components/SourceLabel';
import { ConsentCard } from '../../components/ConsentCard';
import { PayloadPreview } from '../../components/PayloadPreview';
import type { InferenceLogEntry } from '../../components/UnderTheHood';

interface AskTabProps {
  profile: DatasetProfile;
  sourceFile?: File | Blob | null;
  preferredMode: 'private' | 'auto';
  onLogUpdate: (entry: InferenceLogEntry) => void;
}

export function AskTab({ profile, sourceFile, preferredMode, onLogUpdate }: AskTabProps) {
  const [payloadOpts, setPayloadOpts] = useState<PayloadOptions>({
    includeTopValues: false,
    excludedColumns: [],
    excludePiiByDefault: true,
  });

  const [question, setQuestion] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [operationResult, setOperationResult] = useState<OperationResult | null>(null);
  const [mappedOp, setMappedOp] = useState<QueryOperation | null>(null);
  const [ambiguousState, setAmbiguousState] = useState<{
    op: QueryOperation;
    candidates: string[];
    source: InferenceSource;
  } | null>(null);
  const [source, setSource] = useState<InferenceSource | null>(null);
  const [errorState, setErrorState] = useState<DataveilError | null>(null);
  const [showConsent, setShowConsent] = useState(false);
  const [consentReason, setConsentReason] = useState('');
  const [copiedResult, setCopiedResult] = useState(false);
  const [cancelledNotice, setCancelledNotice] = useState(false);
  const [showWork, setShowWork] = useState(true);

  // Manual query builder toggle
  const [showManualBuilder, setShowManualBuilder] = useState(false);
  const [manualType, setManualType] = useState<QueryOperation['type']>('count');
  const [manualTarget, setManualTarget] = useState<string>(
    profile.columns.find((c) => c.type === 'number')?.name || profile.columns[0]?.name || ''
  );
  const [manualGroup, setManualGroup] = useState<string>(
    profile.columns.find((c) => c.type === 'text' || c.type === 'date')?.name || ''
  );
  const [manualDateBucket, setManualDateBucket] = useState<'none' | 'month' | 'year'>('none');
  const [manualLimit, setManualLimit] = useState<number>(10);

  // Reliability: Throttling, AbortController, request ID & mounted guard
  const abortControllerRef = useRef<AbortController | null>(null);
  const lastRequestTimeRef = useRef<number>(0);
  const requestIdRef = useRef<number>(0);
  const mountedRef = useRef(true);
  const [throttleNotice, setThrottleNotice] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortControllerRef.current?.abort();
    };
  }, []);

  const runValidatedOp = async (op: QueryOperation, signal?: AbortSignal): Promise<OperationResult> => {
    const canonical = canonicalizeOperation(op, profile);
    if (sourceFile) {
      return executeStreamingOperation(sourceFile, canonical, profile, signal);
    }
    return executeOperation(canonical, profile, profile.previewRows);
  };

  const handleCancel = () => {
    if (abortControllerRef.current) {
      requestIdRef.current += 1;
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
      lastRequestTimeRef.current = 0;
      setIsLoading(false);
      setCancelledNotice(true);
      setTimeout(() => {
        if (mountedRef.current) setCancelledNotice(false);
      }, 3000);
    }
  };

  const handleCopyResult = () => {
    if (!operationResult) return;
    let text = `${operationResult.humanReadableQuery}\n`;
    if (operationResult.resultType === 'scalar') {
      text += `Result: ${operationResult.exact === false ? '≈ ' : ''}${operationResult.scalarValue}`;
    } else if (operationResult.tableData) {
      text += operationResult.tableData.map((r) => `${r.group}: ${r.value}`).join('\n');
    }
    navigator.clipboard.writeText(text);
    setCopiedResult(true);
    setTimeout(() => {
      if (mountedRef.current) setCopiedResult(false);
    }, 2000);
  };

  const handlePickAmbiguousColumn = async (chosenColumn: string) => {
    if (!ambiguousState) return;
    const reqId = ++requestIdRef.current;
    setIsLoading(true);
    setErrorState(null);
    const resolvedOp: QueryOperation = { ...ambiguousState.op };
    delete resolvedOp.ambiguousColumns;

    if (resolvedOp.type === 'groupBy' || resolvedOp.type === 'topN') {
      if (!resolvedOp.groupColumn) resolvedOp.groupColumn = chosenColumn;
      else resolvedOp.targetColumn = chosenColumn;
    } else {
      resolvedOp.targetColumn = chosenColumn;
    }

    try {
      const canonical = canonicalizeOperation(resolvedOp, profile);
      const validation = validateOperation(canonical, profile);
      if (!validation.valid) {
        throw new Error(validation.error || 'Invalid operation after column selection.');
      }
      const execResult = await runValidatedOp(canonical);
      if (!mountedRef.current || reqId !== requestIdRef.current) return;
      setMappedOp(canonical);
      setOperationResult(execResult);
      setSource(ambiguousState.source);
      setAmbiguousState(null);
    } catch (err) {
      if (!mountedRef.current || reqId !== requestIdRef.current) return;
      setErrorState(mapAIError(err));
    } finally {
      if (mountedRef.current && reqId === requestIdRef.current) {
        setIsLoading(false);
      }
    }
  };

  const askAi = async (forceCloud = false) => {
    if (!question.trim()) return;
    if (isLoading && !forceCloud) return;

    const now = Date.now();
    if (!forceCloud && lastRequestTimeRef.current > 0 && now - lastRequestTimeRef.current < 2000) {
      setThrottleNotice(true);
      setTimeout(() => {
        if (mountedRef.current) setThrottleNotice(false);
      }, 2000);
      return;
    }

    abortControllerRef.current?.abort();
    const abortController = new AbortController();
    abortControllerRef.current = abortController;
    const reqId = ++requestIdRef.current;

    setIsLoading(true);
    setErrorState(null);
    setShowConsent(false);
    setCancelledNotice(false);
    setAmbiguousState(null);

    try {
      const payload = buildAiPayload(profile, payloadOpts);
      // Compact prompt template preserves every rule and whitelist constraint while minimizing token budget
      const prompt = `Map the question to a single JSON QueryOperation (no arithmetic, return ONLY JSON).
types: "count"|"count_distinct"|"sum"|"mean"|"min"|"max"|"groupBy"|"topN"
keys: targetColumn, groupColumn, aggregate("count"|"sum"|"mean"), sortOrder("desc"|"asc"), limit(int), dateBucket("month"|"year"), filters:[{column,operator("="|"!="|">"|">="|"<"|"<="|"contains"|"between"),value,value2}], ambiguousColumns(if unclear)
Max 3 AND filters. Exact schema names only.
QUESTION: "${question.replace(/\r?\n/g, ' ').slice(0, 300)}"
${payload}`;

      const exec = await executeHybridAiTask({
        preferredMode,
        prompt,
        systemInstruction:
          'You are Dataveil AI. Map queries strictly to whitelist JSON QueryOperation objects. Never invent numbers.',
        hasCloudConsent: forceCloud,
        abortSignal: abortController.signal,
      });

      if (!mountedRef.current || reqId !== requestIdRef.current) return;

      if (exec.status === 'CANCELLED') {
        lastRequestTimeRef.current = 0;
        setCancelledNotice(true);
        return;
      }

      if (exec.status === 'NEEDS_CONSENT') {
        lastRequestTimeRef.current = 0;
        setConsentReason(exec.consentReason || 'Cloud consent is required to translate this query.');
        setShowConsent(true);
        return;
      }

      if (exec.status === 'LOCAL_DETERMINISTIC') {
        const numCol = profile.columns.find((c) => c.type === 'number')?.name;
        const localOp: QueryOperation = numCol
          ? { type: 'sum', targetColumn: numCol }
          : { type: 'count' };

        const execRes = await runValidatedOp(localOp, abortController.signal);
        if (!mountedRef.current || reqId !== requestIdRef.current) return;

        setMappedOp(localOp);
        setOperationResult(execRes);
        setSource('LOCAL_DETERMINISTIC');
        lastRequestTimeRef.current = Date.now();

        onLogUpdate({
          modeRequested: exec.decision?.mode || InferenceMode.ONLY_ON_DEVICE,
          sourceReturned: 'LOCAL_DETERMINISTIC',
          latencyMs: exec.latencyMs,
          payloadChars: prompt.length,
          sanitizedPayload: payload,
          consentGranted: false,
          timestamp: new Date().toLocaleTimeString(),
        });
        return;
      }

      if (exec.status === 'ERROR') {
        lastRequestTimeRef.current = 0;
        setErrorState(exec.error || null);
        if (exec.canEscalateToCloud && exec.consentReason) {
          setConsentReason(exec.consentReason);
          setShowConsent(true);
        }
        onLogUpdate({
          modeRequested: exec.decision?.mode || preferredMode,
          sourceReturned: 'ERROR',
          latencyMs: exec.latencyMs,
          payloadChars: prompt.length,
          sanitizedPayload: payload,
          consentGranted: false,
          errorNote: exec.error?.message,
          timestamp: new Date().toLocaleTimeString(),
        });
        return;
      }

      // Real Gemini response -> extract, validate, and execute deterministically
      const op = extractJsonFromAiResponse<QueryOperation>(exec.text!);
      if (!op || typeof op !== 'object' || Array.isArray(op)) {
        const parseErr = mapAIError(
          new Error(
            'Could not parse a structured query from AI output. Try asking for a count, sum, mean, min, max, or groupBy, or use the manual query builder below.'
          )
        );
        lastRequestTimeRef.current = 0;
        setErrorState(parseErr);
        onLogUpdate({
          modeRequested: exec.decision?.mode || preferredMode,
          sourceReturned: 'ERROR',
          latencyMs: exec.latencyMs,
          payloadChars: prompt.length,
          sanitizedPayload: payload,
          consentGranted: exec.provenance === 'IN_CLOUD',
          tokensUsed: exec.tokensUsed,
          errorNote: parseErr.message,
          timestamp: new Date().toLocaleTimeString(),
        });
        return;
      }

      // Ambiguous column disambiguation instead of guessing
      if (op.ambiguousColumns && op.ambiguousColumns.length >= 2) {
        const colLookup = new Map(profile.columns.map((c) => [c.name.toLowerCase(), c.name]));
        const validCandidates = op.ambiguousColumns
          .map((c) => colLookup.get(String(c).toLowerCase()))
          .filter((c): c is string => Boolean(c));
        if (validCandidates.length >= 2) {
          setAmbiguousState({ op, candidates: validCandidates, source: exec.provenance });
          setSource(exec.provenance);
          lastRequestTimeRef.current = Date.now();
          onLogUpdate({
            modeRequested: exec.decision?.mode || preferredMode,
            sourceReturned: exec.provenance,
            latencyMs: exec.latencyMs,
            payloadChars: prompt.length,
            sanitizedPayload: payload,
            consentGranted: exec.provenance === 'IN_CLOUD',
            tokensUsed: exec.tokensUsed,
            timestamp: new Date().toLocaleTimeString(),
          });
          return;
        }
      }

      const canonicalOp = canonicalizeOperation(op, profile);
      const validation = validateOperation(canonicalOp, profile);
      if (!validation.valid) {
        const valErr = mapAIError(
          new Error(`AI generated an invalid operation: ${validation.error}`)
        );
        lastRequestTimeRef.current = 0;
        setErrorState(valErr);
        onLogUpdate({
          modeRequested: exec.decision?.mode || preferredMode,
          sourceReturned: 'ERROR',
          latencyMs: exec.latencyMs,
          payloadChars: prompt.length,
          sanitizedPayload: payload,
          consentGranted: exec.provenance === 'IN_CLOUD',
          tokensUsed: exec.tokensUsed,
          errorNote: valErr.message,
          timestamp: new Date().toLocaleTimeString(),
        });
        return;
      }

      const execResult = await runValidatedOp(canonicalOp, abortController.signal);
      if (!mountedRef.current || reqId !== requestIdRef.current) return;

      setMappedOp(canonicalOp);
      setOperationResult(execResult);
      setSource(exec.provenance);
      lastRequestTimeRef.current = Date.now();

      onLogUpdate({
        modeRequested: exec.decision?.mode || preferredMode,
        sourceReturned: exec.provenance,
        latencyMs: exec.latencyMs,
        payloadChars: prompt.length,
        sanitizedPayload: payload,
        consentGranted: exec.provenance === 'IN_CLOUD',
        tokensUsed: exec.tokensUsed,
        timestamp: new Date().toLocaleTimeString(),
      });
    } catch (err: unknown) {
      if (!mountedRef.current || reqId !== requestIdRef.current) return;
      if (err instanceof DOMException && err.name === 'AbortError') {
        lastRequestTimeRef.current = 0;
        setCancelledNotice(true);
        return;
      }
      lastRequestTimeRef.current = 0;
      setErrorState(mapAIError(err));
    } finally {
      if (mountedRef.current && reqId === requestIdRef.current) {
        setIsLoading(false);
        if (abortControllerRef.current === abortController) {
          abortControllerRef.current = null;
        }
      }
    }
  };

  const handleManualRun = async () => {
    const reqId = ++requestIdRef.current;
    setIsLoading(true);
    setErrorState(null);
    setAmbiguousState(null);

    const isGrouped = manualType === 'groupBy' || manualType === 'topN';
    const numCols = profile.columns.filter((c) => c.type === 'number');
    const chosenTarget =
      manualType === 'count_distinct'
        ? manualTarget
        : numCols.some((c) => c.name === manualTarget)
          ? manualTarget
          : numCols[0]?.name;

    const op: QueryOperation = {
      type: manualType,
      targetColumn: manualType !== 'count' ? chosenTarget : undefined,
      groupColumn: isGrouped ? manualGroup : undefined,
      aggregate: isGrouped ? (chosenTarget ? 'sum' : 'count') : undefined,
      limit: manualType === 'topN' ? manualLimit : undefined,
      sortOrder: isGrouped ? 'desc' : undefined,
      dateBucket: isGrouped && manualDateBucket !== 'none' ? manualDateBucket : undefined,
    };

    try {
      const res = await runValidatedOp(op);
      if (!mountedRef.current || reqId !== requestIdRef.current) return;
      setMappedOp(op);
      setOperationResult(res);
      setSource(null);
    } catch (err) {
      if (!mountedRef.current || reqId !== requestIdRef.current) return;
      setErrorState(mapAIError(err));
    } finally {
      if (mountedRef.current && reqId === requestIdRef.current) {
        setIsLoading(false);
      }
    }
  };

  const sampleQuestions = [
    'Count of records',
    'What is the total sum?',
    'Top 5 groups by sum',
    'Count distinct values',
  ];

  return (
    <div className="w-full space-y-6 text-left" role="tabpanel" aria-label="Ask Questions Module">
      <PayloadPreview profile={profile} options={payloadOpts} onOptionsChange={setPayloadOpts} />

      {/* Natural Language Query Input Card */}
      <div className="bg-white border border-slate-200 rounded-3xl p-5 sm:p-6 shadow-xs space-y-4">
        <div>
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-bold text-slate-900">Ask Your Data (AI Maps, Code Calculates)</h3>
            <span className="text-[10px] bg-slate-100 text-slate-600 px-2 py-0.5 rounded-full font-medium border border-slate-200">
              Zero AI Arithmetic • {sourceFile ? 'Full-File Streaming' : 'Local Execution'}
            </span>
          </div>
          <p className="text-xs text-slate-500 mt-1">
            Gemini translates your question into a whitelist JSON operation. Supports count distinct, top-N, date bucketing, and up to 3 AND filters.
          </p>
        </div>

        <div className="flex flex-col sm:flex-row gap-2">
          <input
            type="text"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && !isLoading && askAi(false)}
            placeholder='e.g., "Top 5 categories by total revenue" or "Count distinct customers"'
            className="flex-1 text-xs p-3 rounded-xl border border-slate-300 focus:outline-hidden focus:ring-2 focus:ring-sky-500 text-slate-800"
          />

          <div className="flex items-center gap-2">
            {isLoading && (
              <button
                type="button"
                onClick={handleCancel}
                className="px-3.5 py-2.5 bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 rounded-xl text-xs font-semibold shadow-xs transition-colors cursor-pointer"
              >
                ⏹ Cancel
              </button>
            )}

            <button
              type="button"
              onClick={() => askAi(false)}
              disabled={isLoading || !question.trim()}
              className="px-5 py-2.5 bg-slate-900 hover:bg-slate-800 active:scale-95 text-white rounded-xl text-xs font-semibold shadow-xs disabled:opacity-50 transition-all cursor-pointer shrink-0 focus-visible:ring-2 focus-visible:ring-sky-500"
            >
              {isLoading ? 'Translating...' : 'Ask'}
            </button>
          </div>
        </div>

        {/* Suggestion pills */}
        <div className="flex flex-wrap items-center gap-1.5 pt-1">
          <span className="text-[11px] text-slate-400">Quick ideas:</span>
          {sampleQuestions.map((q, idx) => (
            <button
              key={idx}
              type="button"
              onClick={() => {
                setQuestion(q);
              }}
              className="px-2.5 py-1 rounded-full text-[11px] bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-200 transition-colors cursor-pointer"
            >
              {q}
            </button>
          ))}
        </div>
      </div>

      {/* Ambiguous Column Disambiguation Prompt */}
      {ambiguousState && (
        <div className="p-5 bg-amber-50 border border-amber-200 rounded-2xl space-y-3">
          <div className="text-xs font-bold text-amber-900">
            Multiple columns match your question — please pick the column instead of guessing:
          </div>
          <div className="flex flex-wrap gap-2">
            {ambiguousState.candidates.map((colName) => (
              <button
                key={colName}
                type="button"
                onClick={() => handlePickAmbiguousColumn(colName)}
                className="px-3 py-1.5 rounded-xl bg-white hover:bg-amber-100 text-amber-900 border border-amber-300 text-xs font-semibold cursor-pointer shadow-2xs"
              >
                Use &ldquo;{colName}&rdquo;
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Throttling Notification */}
      {throttleNotice && (
        <div className="p-2.5 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-800 text-center animate-in fade-in duration-150">
          ⏳ Please wait a moment between queries.
        </div>
      )}

      {/* Cancelled Notification */}
      {cancelledNotice && (
        <div className="p-2.5 bg-slate-100 border border-slate-200 rounded-xl text-xs text-slate-700 text-center animate-in fade-in duration-150">
          Query translation was cancelled by user.
        </div>
      )}

      {/* Loading Skeleton */}
      {isLoading && (
        <div className="bg-white border border-slate-200 rounded-3xl p-6 shadow-xs space-y-4 animate-pulse">
          <div className="h-4 bg-slate-200 rounded-md w-1/4" />
          <div className="h-16 bg-slate-50 rounded-2xl border border-slate-100" />
        </div>
      )}

      {/* Consent Card */}
      {showConsent && (
        <ConsentCard
          payloadPreview={buildAiPayload(profile, payloadOpts)}
          reason={consentReason}
          onConsent={() => askAi(true)}
          onCancel={() => {
            setShowConsent(false);
            lastRequestTimeRef.current = 0;
          }}
          isSubmitting={isLoading}
        />
      )}

      {/* Error state with Retry */}
      {errorState && !showConsent && (
        <div className="p-4 bg-rose-50 border border-rose-200 rounded-2xl text-xs text-rose-800 space-y-2">
          <div className="font-semibold">{errorState.title}</div>
          <div>{errorState.message}</div>
          {errorState.actionableHint && (
            <div className="text-[11px] text-rose-600">{errorState.actionableHint}</div>
          )}
          <div className="pt-1">
            <button
              type="button"
              onClick={() => askAi(false)}
              disabled={!question.trim()}
              className="px-3 py-1 bg-rose-700 hover:bg-rose-800 text-white rounded-lg text-[11px] font-semibold cursor-pointer disabled:opacity-50"
            >
              Retry
            </button>
          </div>
        </div>
      )}

      {/* Operation Execution Result */}
      {operationResult && !isLoading && (
        <div className="bg-white border border-slate-200 rounded-3xl p-6 shadow-xs space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
            <div>
              <span className="text-[10px] uppercase font-bold text-slate-400 tracking-wider">
                Executed Operation
              </span>
              <h4 className="text-sm font-bold text-slate-900">{operationResult.humanReadableQuery}</h4>
            </div>

            <div className="flex items-center space-x-2">
              <button
                type="button"
                onClick={() => setShowWork((v) => !v)}
                className="px-2 py-0.5 rounded-md bg-sky-50 hover:bg-sky-100 text-sky-700 border border-sky-200 text-[11px] font-medium transition-colors cursor-pointer"
              >
                {showWork ? 'Hide Work' : 'Show the Work'}
              </button>
              <button
                type="button"
                onClick={handleCopyResult}
                className="px-2 py-0.5 rounded-md bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-medium transition-colors cursor-pointer"
                title="Copy result"
              >
                {copiedResult ? '✓ Copied!' : '📋 Copy'}
              </button>
              {source ? (
                <SourceLabel source={source} />
              ) : (
                <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-slate-100 text-slate-600">
                  Manual Query
                </span>
              )}
            </div>
          </div>

          {operationResult.warning && (
            <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-800">
              ⚠️ {operationResult.warning}
            </div>
          )}

          {operationResult.resultType === 'scalar' ? (
            <div className="p-6 bg-slate-50 rounded-2xl text-center border border-slate-100">
              <span className="text-xs text-slate-500 uppercase tracking-wide">
                {operationResult.exact === false ? 'Approximate Result (HLL)' : 'Exact Result'}
              </span>
              <div className="text-4xl font-black text-slate-900 mt-1">
                {operationResult.exact === false ? '≈ ' : ''}
                {operationResult.scalarValue?.toLocaleString()}
              </div>
            </div>
          ) : (
            <div className="overflow-x-auto rounded-2xl border border-slate-200">
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-50 text-slate-600 font-semibold border-b border-slate-200">
                  <tr>
                    <th className="py-2.5 px-4">{mappedOp?.groupColumn || 'Group'}</th>
                    <th className="py-2.5 px-4 text-right">Value</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-mono text-[11px]">
                  {operationResult.tableData?.map((row, idx) => (
                    <tr key={idx} className="hover:bg-slate-50/70">
                      <td className="py-2.5 px-4 font-semibold text-slate-900">{row.group}</td>
                      <td className="py-2.5 px-4 text-right text-slate-700">{row.value.toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* Show the work panel */}
          {showWork && (
            <div className="bg-slate-50 border border-slate-200 rounded-2xl p-4 space-y-2 text-[11px]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-bold text-slate-700 uppercase tracking-wider text-[10px]">
                  Show the Work (Deterministic Audit)
                </span>
                <div className="flex flex-wrap items-center gap-2 font-mono text-slate-600">
                  <span>Scanned: {(operationResult.rowsScanned ?? 0).toLocaleString()} rows</span>
                  <span>•</span>
                  <span>Matched: {(operationResult.rowsMatched ?? 0).toLocaleString()} rows</span>
                  <span>•</span>
                  <span>{operationResult.executionMs ?? 0} ms</span>
                  <span>•</span>
                  <span
                    className={
                      operationResult.exact === false ? 'text-amber-700 font-bold' : 'text-emerald-700 font-bold'
                    }
                  >
                    {operationResult.exact === false ? '≈ Approximate' : '✓ Exact'}
                  </span>
                </div>
              </div>
              {operationResult.exactNote && <p className="text-slate-500">{operationResult.exactNote}</p>}
              {operationResult.validatedOperation && (
                <pre className="bg-slate-900 text-slate-200 p-3 rounded-xl overflow-x-auto font-mono text-[10px]">
                  {JSON.stringify(operationResult.validatedOperation, null, 2)}
                </pre>
              )}
            </div>
          )}
        </div>
      )}

      {/* Manual Query Builder Fallback Toggle */}
      <div className="pt-2 text-center">
        <button
          type="button"
          onClick={() => setShowManualBuilder(!showManualBuilder)}
          className="text-xs text-slate-500 hover:text-slate-800 underline cursor-pointer"
        >
          {showManualBuilder ? 'Hide Manual Query Builder' : 'Prefer to build queries manually without AI? Click here'}
        </button>

        {showManualBuilder && (
          <div className="mt-4 p-5 bg-white border border-slate-200 rounded-3xl shadow-xs text-left space-y-4">
            <h4 className="text-xs font-bold text-slate-900">Deterministic Query Builder (Zero AI)</h4>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
              <div>
                <label className="block text-[11px] font-semibold text-slate-600 mb-1">Operation Type</label>
                <select
                  value={manualType}
                  onChange={(e) => setManualType(e.target.value as QueryOperation['type'])}
                  className="w-full p-2 border border-slate-300 rounded-xl text-xs"
                >
                  <option value="count">Count Rows</option>
                  <option value="count_distinct">Count Distinct</option>
                  <option value="sum">Sum</option>
                  <option value="mean">Average (Mean)</option>
                  <option value="min">Minimum</option>
                  <option value="max">Maximum</option>
                  <option value="groupBy">Group By</option>
                  <option value="topN">Top N</option>
                </select>
              </div>

              {manualType !== 'count' && (
                <div>
                  <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                    {manualType === 'count_distinct' ? 'Target Column' : 'Numeric Target Column'}
                  </label>
                  <select
                    value={manualTarget}
                    onChange={(e) => setManualTarget(e.target.value)}
                    className="w-full p-2 border border-slate-300 rounded-xl text-xs"
                  >
                    {(manualType === 'count_distinct'
                      ? profile.columns
                      : profile.columns.filter((c) => c.type === 'number')
                    ).map((c) => (
                      <option key={c.name} value={c.name}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {(manualType === 'groupBy' || manualType === 'topN') && (
                <>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-600 mb-1">Group By Column</label>
                    <select
                      value={manualGroup}
                      onChange={(e) => setManualGroup(e.target.value)}
                      className="w-full p-2 border border-slate-300 rounded-xl text-xs"
                    >
                      {profile.columns.map((c) => (
                        <option key={c.name} value={c.name}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-[11px] font-semibold text-slate-600 mb-1">Date Bucket</label>
                    <select
                      value={manualDateBucket}
                      onChange={(e) => setManualDateBucket(e.target.value as 'none' | 'month' | 'year')}
                      className="w-full p-2 border border-slate-300 rounded-xl text-xs"
                    >
                      <option value="none">None</option>
                      <option value="month">Month (YYYY-MM)</option>
                      <option value="year">Year (YYYY)</option>
                    </select>
                  </div>

                  {manualType === 'topN' && (
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-600 mb-1">Limit (N)</label>
                      <input
                        type="number"
                        min={1}
                        max={100}
                        value={manualLimit}
                        onChange={(e) => setManualLimit(Math.max(1, Math.min(100, Number(e.target.value) || 10)))}
                        className="w-full p-2 border border-slate-300 rounded-xl text-xs"
                      />
                    </div>
                  )}
                </>
              )}
            </div>

            <div className="flex justify-end">
              <button
                type="button"
                onClick={handleManualRun}
                className="px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white font-semibold text-xs rounded-xl shadow-xs transition-colors cursor-pointer"
              >
                Execute Manual Query
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
