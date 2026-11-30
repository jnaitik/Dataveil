import { useState, useRef, useEffect } from 'react';
import { InferenceMode } from '../../ai/aiClient';
import { executeHybridAiTask } from '../../ai/hybridRunner';
import { buildGateTestPrompt } from '../../ai/prompts';
import type { DataveilError } from '../../ai/errors';
import { SourceLabel, type InferenceSource } from '../../components/SourceLabel';
import { ConsentCard } from '../../components/ConsentCard';
import { type InferenceLogEntry } from '../../components/UnderTheHood';

interface GateTestHarnessProps {
  preferredMode: 'private' | 'auto';
  onLogUpdate: (entry: InferenceLogEntry) => void;
}

export function GateTestHarness({ preferredMode, onLogUpdate }: GateTestHarnessProps) {
  const [topic, setTopic] = useState(
    'Amount column has positive numeric values with min=10, max=500, mean=125'
  );
  const [isRunning, setIsRunning] = useState(false);
  const [responseOutput, setResponseOutput] = useState<string | null>(null);
  const [responseSource, setResponseSource] = useState<InferenceSource | null>(null);
  const [errorState, setErrorState] = useState<DataveilError | null>(null);
  const [showConsentCard, setShowConsentCard] = useState(false);
  const [consentReason, setConsentReason] = useState<string>('');
  const [simulateUnavailable, setSimulateUnavailable] = useState(false);
  const [cancelledNotice, setCancelledNotice] = useState(false);

  const abortControllerRef = useRef<AbortController | null>(null);
  const requestIdRef = useRef<number>(0);
  const mountedRef = useRef<boolean>(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortControllerRef.current?.abort();
    };
  }, []);

  const handleCancel = () => {
    if (abortControllerRef.current) {
      requestIdRef.current += 1;
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
      setIsRunning(false);
      setCancelledNotice(true);
    }
  };

  const executeInference = async (forceCloud = false) => {
    if (isRunning && !forceCloud) return;

    abortControllerRef.current?.abort();
    const abortController = new AbortController();
    abortControllerRef.current = abortController;
    const reqId = ++requestIdRef.current;

    setIsRunning(true);
    setErrorState(null);
    setResponseOutput(null);
    setShowConsentCard(false);
    setCancelledNotice(false);

    try {
      const promptText = buildGateTestPrompt(topic);
      const exec = await executeHybridAiTask({
        preferredMode,
        prompt: promptText,
        systemInstruction: 'You are a private CSV assistant. Be concise. Do not invent numbers.',
        hasCloudConsent: forceCloud,
        abortSignal: abortController.signal,
        simulateDeviceUnavailable: simulateUnavailable,
      });

      if (!mountedRef.current || reqId !== requestIdRef.current) return;

      if (exec.status === 'CANCELLED') {
        setCancelledNotice(true);
        return;
      }

      if (exec.status === 'NEEDS_CONSENT') {
        setConsentReason(exec.consentReason || 'Consent required for cloud execution.');
        setShowConsentCard(true);
        return;
      }

      if (exec.status === 'LOCAL_DETERMINISTIC') {
        setResponseSource('LOCAL_DETERMINISTIC');
        setResponseOutput(
          `[Local Deterministic Fallback] Firebase AI Logic is not configured in this environment. Summary values cannot be enriched by Gemini without Firebase configuration.`
        );
        onLogUpdate({
          modeRequested: exec.decision?.mode || InferenceMode.ONLY_ON_DEVICE,
          sourceReturned: 'LOCAL_DETERMINISTIC',
          latencyMs: exec.latencyMs,
          payloadChars: promptText.length,
          sanitizedPayload: promptText,
          consentGranted: false,
          timestamp: new Date().toLocaleTimeString(),
        });
        return;
      }

      if (exec.status === 'ERROR') {
        setErrorState(exec.error || null);
        if (exec.canEscalateToCloud && exec.consentReason) {
          setConsentReason(exec.consentReason);
          setShowConsentCard(true);
        }
        onLogUpdate({
          modeRequested: exec.decision?.mode || preferredMode,
          sourceReturned: 'ERROR',
          latencyMs: exec.latencyMs,
          payloadChars: promptText.length,
          sanitizedPayload: promptText,
          consentGranted: false,
          errorNote: exec.error?.message,
          timestamp: new Date().toLocaleTimeString(),
        });
        return;
      }

      setResponseOutput(exec.text || '');
      setResponseSource(exec.provenance);
      onLogUpdate({
        modeRequested: exec.decision?.mode || preferredMode,
        sourceReturned: exec.provenance,
        latencyMs: exec.latencyMs,
        payloadChars: promptText.length,
        sanitizedPayload: promptText,
        consentGranted: exec.provenance === 'IN_CLOUD',
        tokensUsed: exec.tokensUsed,
        timestamp: new Date().toLocaleTimeString(),
      });
    } finally {
      if (mountedRef.current && reqId === requestIdRef.current) {
        setIsRunning(false);
        if (abortControllerRef.current === abortController) {
          abortControllerRef.current = null;
        }
      }
    }
  };

  return (
    <div className="w-full max-w-xl mx-auto bg-white border border-slate-200 rounded-2xl p-6 text-left shadow-sm space-y-4">
      <div className="flex items-center justify-between border-b border-slate-100 pb-3">
        <div>
          <h3 className="text-sm font-bold text-slate-800">Phase 4 Verification Gate</h3>
          <p className="text-xs text-slate-500">Test on-device (Private) vs consent-gated cloud inference</p>
        </div>
        <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-slate-100 text-slate-700">
          GATE 4
        </span>
      </div>

      {/* Input query */}
      <div>
        <label className="block text-xs font-semibold text-slate-700 mb-1">
          Synthetic Summary Input:
        </label>
        <textarea
          value={topic}
          onChange={(e) => setTopic(e.target.value)}
          rows={2}
          className="w-full text-xs font-mono p-2.5 rounded-lg border border-slate-300 focus:outline-none focus:ring-2 focus:ring-sky-500 text-slate-800"
          placeholder="Enter a column summary description..."
        />
      </div>

      {/* Control Buttons */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <div className="flex items-center gap-2">
          {isRunning && (
            <button
              type="button"
              onClick={handleCancel}
              className="px-3 py-2 bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 rounded-lg text-xs font-semibold cursor-pointer"
            >
              ⏹ Cancel
            </button>
          )}
          <button
            type="button"
            onClick={() => executeInference(false)}
            disabled={isRunning}
            className="px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white rounded-lg text-xs font-semibold shadow-xs disabled:opacity-50 transition-colors cursor-pointer"
          >
            {isRunning ? 'Processing...' : 'Run On-Device (Private Mode)'}
          </button>
        </div>

        {/* Developer simulation toggle */}
        <label className="flex items-center space-x-2 text-xs text-slate-600 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={simulateUnavailable}
            onChange={(e) => setSimulateUnavailable(e.target.checked)}
            className="rounded border-slate-300 text-sky-600 focus:ring-sky-500"
          />
          <span>Simulate device unavailable</span>
        </label>
      </div>

      {cancelledNotice && (
        <div className="p-2.5 bg-slate-100 border border-slate-200 rounded-lg text-xs text-slate-700 text-center">
          Verification request cancelled by user.
        </div>
      )}

      {/* Consent Card when triggered */}
      {showConsentCard && (
        <ConsentCard
          payloadPreview={buildGateTestPrompt(topic)}
          reason={consentReason}
          onConsent={() => executeInference(true)}
          onCancel={() => setShowConsentCard(false)}
          isSubmitting={isRunning}
        />
      )}

      {/* Error state */}
      {errorState && !showConsentCard && (
        <div className="p-3 bg-rose-50 border border-rose-200 rounded-lg text-xs text-rose-800 space-y-1">
          <div className="font-semibold">{errorState.title}</div>
          <div>{errorState.message}</div>
          {errorState.actionableHint && (
            <div className="text-[11px] text-rose-600">{errorState.actionableHint}</div>
          )}
        </div>
      )}

      {/* Successful output with true source label */}
      {responseOutput && responseSource && (
        <div className="mt-4 p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide">
              Response Output
            </span>
            <SourceLabel source={responseSource} />
          </div>
          <p className="text-xs text-slate-800 leading-relaxed font-sans">{responseOutput}</p>
        </div>
      )}
    </div>
  );
}
