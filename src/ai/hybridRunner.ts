import { InferenceMode } from 'firebase/ai';
import {
  checkDeviceModelAvailability,
  DEFAULT_AVAILABILITY_TIMEOUT_MS,
  type DeviceModelAvailability,
} from './guard';
import { routeInference, type RouteDecision } from './router';
import {
  createModelInstance,
  generateWithTimeout,
  DEFAULT_INFERENCE_TIMEOUT_MS,
} from './aiClient';
import { mapAIError, type DataveilError } from './errors';
import type { InferenceSource } from '../components/SourceLabel';

export type HybridExecutionStatus =
  | 'SUCCESS'
  | 'NEEDS_CONSENT'
  | 'LOCAL_DETERMINISTIC'
  | 'CANCELLED'
  | 'ERROR';

export interface HybridTaskOptions {
  preferredMode: 'private' | 'auto';
  prompt: string;
  systemInstruction: string;
  hasCloudConsent: boolean;
  abortSignal: AbortSignal;
  temperature?: number;
  availabilityTimeoutMs?: number;
  inferenceTimeoutMs?: number;
  /** Testing/diagnostic hook (used only by GateTestHarness simulation checkbox) */
  simulateDeviceUnavailable?: boolean;
}

export interface HybridTaskResult {
  status: HybridExecutionStatus;
  provenance: InferenceSource;
  text?: string;
  decision?: RouteDecision;
  deviceAvailability?: DeviceModelAvailability;
  latencyMs: number;
  error?: DataveilError;
  /** True when strict on-device execution failed cleanly and user may choose cloud fallback via consent */
  canEscalateToCloud?: boolean;
  consentReason?: string;
  tokensUsed?: number;
}

/**
 * Normalizes SDK provenance strings (`"on_device"`, `"in_cloud"`, etc.)
 * into Dataveil's canonical `'ON_DEVICE' | 'IN_CLOUD'` values.
 */
export function normalizeSdkInferenceSource(
  rawSource: unknown,
  requestedMode: InferenceMode
): 'ON_DEVICE' | 'IN_CLOUD' {
  if (typeof rawSource === 'string') {
    const normalized = rawSource.trim().toLowerCase();
    if (normalized === 'on_device' || normalized === 'on-device') {
      return 'ON_DEVICE';
    }
    if (normalized === 'in_cloud' || normalized === 'in-cloud' || normalized === 'cloud') {
      return 'IN_CLOUD';
    }
  }
  return requestedMode === InferenceMode.ONLY_ON_DEVICE ? 'ON_DEVICE' : 'IN_CLOUD';
}

export function isUserAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err instanceof DOMException && err.name === 'AbortError') return true;
  if (err instanceof Error && err.name === 'AbortError') return true;
  return false;
}

/**
 * Shared Hybrid AI execution pipeline used across Explain, Suggested Charts, Ask, and Gate modules.
 *
 * Guarantees:
 * - Bounded availability check timeout (never hangs loading UI)
 * - Strict consent gating (never bypasses consent or silently switches to cloud)
 * - Cooperative AbortSignal + timeout cancellation for both cloud & Chrome on-device calls
 * - Honest separation between ON_DEVICE, IN_CLOUD, LOCAL_DETERMINISTIC, and ERROR outcomes
 */
export async function executeHybridAiTask(options: HybridTaskOptions): Promise<HybridTaskResult> {
  const {
    preferredMode,
    prompt,
    systemInstruction,
    hasCloudConsent,
    abortSignal,
    temperature = 0.2,
    availabilityTimeoutMs = DEFAULT_AVAILABILITY_TIMEOUT_MS,
    inferenceTimeoutMs = DEFAULT_INFERENCE_TIMEOUT_MS,
    simulateDeviceUnavailable = false,
  } = options;

  const startTime = performance.now();

  if (abortSignal.aborted) {
    return {
      status: 'CANCELLED',
      provenance: 'ERROR',
      latencyMs: 0,
    };
  }

  let decision: RouteDecision | undefined;

  try {
    const avail: DeviceModelAvailability = simulateDeviceUnavailable
      ? 'unavailable'
      : await checkDeviceModelAvailability({
          timeoutMs: availabilityTimeoutMs,
          signal: abortSignal,
        });

    if (abortSignal.aborted) {
      return {
        status: 'CANCELLED',
        provenance: 'ERROR',
        latencyMs: Math.round(performance.now() - startTime),
      };
    }

    const isDeviceAvailable = avail === 'available';

    decision = routeInference({
      userSetting: preferredMode,
      payloadLength: prompt.length,
      hasCloudConsent,
      isDeviceModelAvailable: isDeviceAvailable,
    });

    if (decision.needsConsent && !hasCloudConsent) {
      return {
        status: 'NEEDS_CONSENT',
        provenance: 'LOCAL_DETERMINISTIC',
        decision,
        deviceAvailability: avail,
        consentReason: decision.reason,
        latencyMs: Math.round(performance.now() - startTime),
      };
    }

    // Fail fast if offline and trying to reach cloud without local model
    const targetsCloud =
      decision.mode === InferenceMode.ONLY_IN_CLOUD ||
      decision.mode === InferenceMode.PREFER_IN_CLOUD ||
      (decision.mode === InferenceMode.PREFER_ON_DEVICE && !isDeviceAvailable);

    if (targetsCloud && typeof navigator !== 'undefined' && navigator.onLine === false) {
      return {
        status: 'ERROR',
        provenance: 'ERROR',
        decision,
        deviceAvailability: avail,
        latencyMs: Math.round(performance.now() - startTime),
        error: mapAIError(new Error('Offline: network connection unavailable')),
      };
    }

    const model = createModelInstance({
      mode: decision.mode,
      systemInstruction,
      temperature,
      abortSignal,
      timeoutMs: inferenceTimeoutMs,
    });

    // Firebase not configured (e.g., automated test environment or unconfigured local dev)
    if (!model) {
      return {
        status: 'LOCAL_DETERMINISTIC',
        provenance: 'LOCAL_DETERMINISTIC',
        decision,
        deviceAvailability: avail,
        latencyMs: Math.round(performance.now() - startTime),
      };
    }

    const result = await generateWithTimeout(model, prompt, {
      timeoutMs: inferenceTimeoutMs,
      signal: abortSignal,
    });

    const latencyMs = Math.round(performance.now() - startTime);
    const text = result?.response?.text?.();
    if (!text || !text.trim()) {
      throw new Error('Model returned an empty response.');
    }

    const provenance = normalizeSdkInferenceSource(
      (result.response as unknown as { inferenceSource?: unknown }).inferenceSource,
      decision.mode
    );

    const tokensUsed = result.response.usageMetadata?.totalTokenCount;

    return {
      status: 'SUCCESS',
      provenance,
      text,
      decision,
      deviceAvailability: avail,
      latencyMs,
      tokensUsed,
    };
  } catch (err: unknown) {
    const latencyMs = Math.round(performance.now() - startTime);

    if (isUserAbortError(err, abortSignal)) {
      return {
        status: 'CANCELLED',
        provenance: 'ERROR',
        decision,
        latencyMs,
      };
    }

    const mapped = mapAIError(err);
    const canEscalateToCloud =
      !hasCloudConsent && decision?.mode === InferenceMode.ONLY_ON_DEVICE;

    return {
      status: 'ERROR',
      provenance: 'ERROR',
      decision,
      latencyMs,
      error: mapped,
      canEscalateToCloud,
      consentReason: canEscalateToCloud
        ? `On-device model failed: ${mapped.message}`
        : undefined,
    };
  }
}
