export type DeviceModelAvailability =
  | 'available'
  | 'downloadable'
  | 'downloading'
  | 'unavailable'
  | 'unsupported';

export interface AvailabilityCheckOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * Maximum ms to wait for the browser Prompt API availability check.
 * If the Promise never settles (e.g. Chrome AI flags enabled but model still
 * initialising or stalled), treat the model as unavailable so callers never hang.
 */
export const DEFAULT_AVAILABILITY_TIMEOUT_MS = 8000;

const TEXT_CREATE_CORE_OPTIONS = {
  expectedInputs: [{ type: 'text', languages: ['en'] }],
  expectedOutputs: [{ type: 'text', languages: ['en'] }],
};

function normalizeAvailabilityStatus(raw: unknown): DeviceModelAvailability {
  if (typeof raw !== 'string') return 'unavailable';
  const normalized = raw.trim().toLowerCase();
  switch (normalized) {
    case 'available':
    case 'readily':
      return 'available';
    case 'downloadable':
    case 'after-download':
      return 'downloadable';
    case 'downloading':
      return 'downloading';
    case 'unavailable':
    case 'no':
      return 'unavailable';
    default:
      return 'unavailable';
  }
}

async function queryBrowserAvailability(): Promise<DeviceModelAvailability> {
  const win = window as unknown as {
    LanguageModel?: {
      availability?: (options?: unknown) => Promise<string>;
    };
    ai?: {
      languageModel?: {
        availability?: (options?: unknown) => Promise<string>;
        capabilities?: () => Promise<{ available: string }>;
      };
    };
  };

  try {
    // 1. Standard Chrome Prompt API global (`LanguageModel.availability`)
    if (typeof win.LanguageModel?.availability === 'function') {
      try {
        // Match text-only options used in aiClient createOptions so desktop Chrome
        // does not reject for missing multimodal image support.
        const status = await win.LanguageModel.availability(TEXT_CREATE_CORE_OPTIONS);
        return normalizeAvailabilityStatus(status);
      } catch {
        const status = await win.LanguageModel.availability();
        return normalizeAvailabilityStatus(status);
      }
    }

    // 2. Legacy `window.ai.languageModel` namespace
    if (typeof win.ai?.languageModel?.availability === 'function') {
      const status = await win.ai.languageModel.availability();
      return normalizeAvailabilityStatus(status);
    }

    if (typeof win.ai?.languageModel?.capabilities === 'function') {
      const caps = await win.ai.languageModel.capabilities();
      return normalizeAvailabilityStatus(caps?.available);
    }
  } catch (err) {
    console.warn('[Guard] Prompt API availability check warning:', err);
    return 'unavailable';
  }

  return 'unsupported';
}

/**
 * Checks whether the browser's on-device Gemini Nano model is available.
 *
 * RELIABILITY:
 * - Races the Prompt API availability check against an 8-second timeout.
 * - Cleans up timers and AbortSignal listeners cleanly.
 * - If the API exists in Chrome and times out, treats the model as `'unavailable'`
 *   so callers can safely show cloud consent or fallback without hanging.
 */
export async function checkDeviceModelAvailability(
  options: AvailabilityCheckOptions = {}
): Promise<DeviceModelAvailability> {
  if (typeof window === 'undefined') {
    return 'unsupported';
  }

  const { timeoutMs = DEFAULT_AVAILABILITY_TIMEOUT_MS, signal } = options;

  if (signal?.aborted) {
    throw new DOMException('Availability check cancelled', 'AbortError');
  }

  const win = window as unknown as {
    LanguageModel?: { availability?: unknown };
    ai?: { languageModel?: { availability?: unknown; capabilities?: unknown } };
  };
  const hasApi =
    typeof win.LanguageModel?.availability === 'function' ||
    typeof win.ai?.languageModel?.availability === 'function' ||
    typeof win.ai?.languageModel?.capabilities === 'function';

  if (!hasApi) {
    return 'unsupported';
  }

  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;

  const racePromise = new Promise<DeviceModelAvailability>((resolve, reject) => {
    timeoutHandle = setTimeout(() => {
      console.warn(
        `[Guard] Device model availability check timed out after ${timeoutMs}ms. Treating as unavailable.`
      );
      resolve('unavailable');
    }, timeoutMs);

    if (signal) {
      onAbort = () => reject(new DOMException('Availability check cancelled', 'AbortError'));
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });

  try {
    return await Promise.race([queryBrowserAvailability(), racePromise]);
  } finally {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
    }
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}
