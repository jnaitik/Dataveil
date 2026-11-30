import {
  getAI,
  GoogleAIBackend,
  getGenerativeModel,
  InferenceMode,
  type GenerativeModel,
  type GenerateContentResult,
  type LanguageModelPromptOptions,
} from 'firebase/ai';
import { app, isFirebaseConfigured } from './firebaseApp';

export { InferenceMode, type GenerativeModel, type GenerateContentResult };

/** Default timeout for a single AI generateContent call (30 seconds). */
export const DEFAULT_INFERENCE_TIMEOUT_MS = 30_000;

let aiInstance: ReturnType<typeof getAI> | null = null;

export function getAIService() {
  if (!isFirebaseConfigured() || !app) {
    return null;
  }
  if (!aiInstance) {
    aiInstance = getAI(app, {
      backend: new GoogleAIBackend(),
    });
  }
  return aiInstance;
}

export interface ModelOptions {
  mode?: InferenceMode;
  inCloudModel?: string;
  systemInstruction?: string;
  temperature?: number;
  abortSignal?: AbortSignal;
  timeoutMs?: number;
}

export function createModelInstance(options: ModelOptions = {}): GenerativeModel | null {
  const ai = getAIService();
  if (!ai) {
    return null;
  }

  const {
    mode = InferenceMode.ONLY_ON_DEVICE,
    inCloudModel = 'gemini-3.5-flash-lite',
    systemInstruction,
    temperature = 0.2,
    abortSignal,
    timeoutMs = DEFAULT_INFERENCE_TIMEOUT_MS,
  } = options;

  const promptOptions = (abortSignal
    ? { signal: abortSignal }
    : undefined) as LanguageModelPromptOptions | undefined;

  return getGenerativeModel(
    ai,
    {
      mode,
      inCloudParams: {
        model: inCloudModel,
        generationConfig: {
          temperature,
        },
        systemInstruction: systemInstruction || undefined,
      },
      onDeviceParams: {
        createOptions: {
          signal: abortSignal,
          // Dataveil is text-only; override SDK default expectedInputs which includes
          // `{ type: 'image' }` and can falsely fail on desktop text-only Nano builds.
          expectedInputs: [{ type: 'text', languages: ['en'] }],
          expectedOutputs: [{ type: 'text', languages: ['en'] }],
          initialPrompts: systemInstruction
            ? [
                {
                  role: 'system',
                  content: [{ type: 'text', value: systemInstruction }],
                },
              ]
            : undefined,
        },
        promptOptions,
      },
    },
    { timeout: timeoutMs }
  );
}

export interface GenerateWithTimeoutOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * Executes model.generateContent with:
 * 1. Cooperative AbortSignal propagation (`model.generateContent(prompt, { signal, timeout })`)
 *    so Firebase AI SDK genuinely aborts underlying HTTP fetch calls when cancelled or timed out.
 * 2. Hard Promise timeout fallback so hanging on-device Chrome Prompt API sessions
 *    (which do not honor fetch timeouts inside ChromeAdapterImpl) still terminate cleanly.
 */
export async function generateWithTimeout(
  model: GenerativeModel,
  prompt: string,
  options: number | GenerateWithTimeoutOptions = DEFAULT_INFERENCE_TIMEOUT_MS
): Promise<GenerateContentResult> {
  const timeoutMs =
    typeof options === 'number' ? options : (options.timeoutMs ?? DEFAULT_INFERENCE_TIMEOUT_MS);
  const externalSignal = typeof options === 'number' ? undefined : options.signal;

  if (externalSignal?.aborted) {
    throw new DOMException('AI inference request cancelled by user', 'AbortError');
  }

  const internalController = new AbortController();
  let timedOut = false;
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  let onExternalAbort: (() => void) | undefined;

  const raceRejectionPromise = new Promise<never>((_, reject) => {
    timeoutHandle = setTimeout(() => {
      timedOut = true;
      const timeoutErr = new DOMException(
        `AI inference request timed out after ${Math.round(timeoutMs / 1000)}s.`,
        'TimeoutError'
      );
      internalController.abort(timeoutErr);
      reject(timeoutErr);
    }, timeoutMs);

    if (externalSignal) {
      onExternalAbort = () => {
        const abortErr = new DOMException('AI inference request cancelled by user', 'AbortError');
        internalController.abort(abortErr);
        reject(abortErr);
      };
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  });

  try {
    const requestPromise = model.generateContent(prompt, {
      signal: internalController.signal,
      timeout: timeoutMs,
    });
    return await Promise.race([requestPromise, raceRejectionPromise]);
  } catch (err: unknown) {
    if (timedOut) {
      throw new DOMException(
        `AI inference request timed out after ${Math.round(timeoutMs / 1000)}s.`,
        'TimeoutError'
      );
    }
    throw err;
  } finally {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
    }
    if (externalSignal && onExternalAbort) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}
