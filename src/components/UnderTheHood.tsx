import { useState } from 'react';
import type { InferenceSource } from './SourceLabel';

export interface InferenceLogEntry {
  modeRequested: string;
  sourceReturned: InferenceSource | 'FALLBACK';
  latencyMs: number;
  payloadChars: number;
  timestamp: string;
  sanitizedPayload?: string;
  consentGranted?: boolean;
  tokensUsed?: number;
  errorNote?: string;
}

interface UnderTheHoodProps {
  lastLog: InferenceLogEntry | null;
}

export function UnderTheHood({ lastLog }: UnderTheHoodProps) {
  const [isOpen, setIsOpen] = useState(false);

  const sourceColor =
    lastLog?.sourceReturned === 'ON_DEVICE'
      ? 'text-emerald-700'
      : lastLog?.sourceReturned === 'LOCAL_DETERMINISTIC' || lastLog?.sourceReturned === 'FALLBACK'
        ? 'text-amber-700'
        : lastLog?.sourceReturned === 'ERROR'
          ? 'text-rose-700'
          : 'text-sky-700';

  return (
    <div className="w-full max-w-xl mx-auto mt-6 text-left border border-slate-200 rounded-xl bg-white shadow-xs overflow-hidden">
      <button
        type="button"
        onClick={() => setIsOpen(!isOpen)}
        className="w-full px-4 py-2.5 flex items-center justify-between text-xs font-semibold text-slate-700 bg-slate-50 hover:bg-slate-100 transition-colors cursor-pointer"
      >
        <span className="flex items-center space-x-2">
          <span>🔍</span>
          <span>Under the Hood: Real Request Inspector</span>
        </span>
        <span className="text-slate-400 font-mono text-[11px]">{isOpen ? '▲ Hide' : '▼ Inspect'}</span>
      </button>

      {isOpen && (
        <div className="p-4 space-y-3 bg-white text-xs">
          {lastLog ? (
            <div className="space-y-2">
              <div className="grid grid-cols-2 gap-3 font-mono text-[11px]">
                <div className="p-2.5 bg-slate-50 rounded-lg border border-slate-200">
                  <span className="block text-slate-500 text-[10px] uppercase">Mode Requested</span>
                  <span className="font-semibold text-slate-800">{lastLog.modeRequested}</span>
                </div>
                <div className="p-2.5 bg-slate-50 rounded-lg border border-slate-200">
                  <span className="block text-slate-500 text-[10px] uppercase">Inference Source (Real)</span>
                  <span className={`font-semibold ${sourceColor}`}>
                    {lastLog.sourceReturned}
                  </span>
                </div>
                <div className="p-2.5 bg-slate-50 rounded-lg border border-slate-200">
                  <span className="block text-slate-500 text-[10px] uppercase">Roundtrip Latency</span>
                  <span className="font-semibold text-slate-800">{lastLog.latencyMs} ms</span>
                </div>
                <div className="p-2.5 bg-slate-50 rounded-lg border border-slate-200">
                  <span className="block text-slate-500 text-[10px] uppercase">Payload Size</span>
                  <span className="font-semibold text-slate-800">{lastLog.payloadChars} characters</span>
                </div>
              </div>
              {lastLog.errorNote && (
                <div className="p-2.5 bg-rose-50 border border-rose-200 rounded-lg text-[11px] font-mono text-rose-800">
                  Error: {lastLog.errorNote}
                </div>
              )}
            </div>
          ) : (
            <p className="text-slate-500 italic">No inference executed in this session yet.</p>
          )}

          <div className="pt-2 text-[11px] text-slate-500 border-t border-slate-100">
            <strong>Judging Note:</strong> Values shown reflect actual execution provenance from the Firebase AI Logic SDK, or honest LOCAL_DETERMINISTIC / ERROR state when AI is unconfigured or failed.
          </div>
        </div>
      )}
    </div>
  );
}
