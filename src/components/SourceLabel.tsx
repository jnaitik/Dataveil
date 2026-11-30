export type InferenceSource = 'ON_DEVICE' | 'IN_CLOUD' | 'LOCAL_DETERMINISTIC' | 'ERROR';

interface SourceLabelProps {
  source: InferenceSource | string;
  className?: string;
  showTooltip?: boolean;
}

export function SourceLabel({ source, className = '', showTooltip = true }: SourceLabelProps) {
  const normalized = String(source || '').trim().toUpperCase();
  const isOnDevice = normalized === 'ON_DEVICE' || normalized === 'ON-DEVICE';
  const isLocalDeterministic =
    normalized === 'LOCAL_DETERMINISTIC' || normalized === 'DETERMINISTIC' || normalized === 'LOCAL-MATH';
  const isError = normalized === 'ERROR';

  if (isLocalDeterministic) {
    return (
      <div className={`inline-flex items-center space-x-1.5 ${className}`}>
        <span
          className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold tracking-wide border shadow-xs bg-amber-50 text-amber-800 border-amber-300"
          title={
            showTooltip
              ? 'Computed deterministically from local statistics without calling Gemini AI.'
              : undefined
          }
        >
          <span className="w-1.5 h-1.5 rounded-full mr-1.5 bg-amber-500" />
          Local deterministic (No AI)
        </span>
      </div>
    );
  }

  if (isError) {
    return (
      <div className={`inline-flex items-center space-x-1.5 ${className}`}>
        <span
          className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold tracking-wide border shadow-xs bg-rose-50 text-rose-800 border-rose-300"
          title={showTooltip ? 'AI inference failed or timed out.' : undefined}
        >
          <span className="w-1.5 h-1.5 rounded-full mr-1.5 bg-rose-500" />
          Inference failed
        </span>
      </div>
    );
  }

  return (
    <div className={`inline-flex items-center space-x-1.5 ${className}`}>
      <span
        className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold tracking-wide border shadow-xs ${
          isOnDevice
            ? 'bg-emerald-50 text-emerald-800 border-emerald-300'
            : 'bg-sky-50 text-sky-800 border-sky-300'
        }`}
        title={
          showTooltip
            ? isOnDevice
              ? 'Computed on your device with Chrome Gemini Nano. Zero data left your computer.'
              : 'Computed in Google Cloud with Gemini after explicit one-time user consent.'
            : undefined
        }
      >
        <span
          className={`w-1.5 h-1.5 rounded-full mr-1.5 ${
            isOnDevice ? 'bg-emerald-600 animate-pulse' : 'bg-sky-600'
          }`}
        />
        {isOnDevice ? 'On your device' : 'In the cloud'}
      </span>
    </div>
  );
}
