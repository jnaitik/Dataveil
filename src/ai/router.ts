import { InferenceMode } from 'firebase/ai';
import { getShortPayloadCharLimit } from '../lib/remoteConfig';

export interface RouteDecision {
  mode: InferenceMode;
  needsConsent: boolean;
  reason: string;
}

export interface RouteOptions {
  userSetting: 'private' | 'auto';
  payloadLength: number;
  hasCloudConsent: boolean;
  isDeviceModelAvailable: boolean;
  developerForceCloud?: boolean;
}

export function routeInference(options: RouteOptions): RouteDecision {
  const {
    userSetting,
    payloadLength,
    hasCloudConsent,
    isDeviceModelAvailable,
    developerForceCloud,
  } = options;

  // Developer toggle (test/dev environments only — strictly disabled in production builds)
  if (!import.meta.env.PROD && import.meta.env.DEV && developerForceCloud) {
    return {
      mode: InferenceMode.ONLY_IN_CLOUD,
      needsConsent: false,
      reason: 'Developer toggle: ONLY_IN_CLOUD forced for testing',
    };
  }

  const limit = getShortPayloadCharLimit();

  // 1. Private Mode (Strict default: NEVER send to cloud without explicit consent)
  if (userSetting === 'private') {
    if (hasCloudConsent) {
      // When the device model is already flagged 'available' (e.g., user escalated after an
      // on-device timeout or oversized prompt), use ONLY_IN_CLOUD so the Firebase SDK does not
      // silently fall back to the stalled on-device model and mask cloud API/App Check errors.
      return {
        mode: isDeviceModelAvailable ? InferenceMode.ONLY_IN_CLOUD : InferenceMode.PREFER_IN_CLOUD,
        needsConsent: false,
        reason: !isDeviceModelAvailable
          ? 'On-device unavailable; one-time cloud consent granted'
          : payloadLength > limit
            ? 'Payload exceeds on-device budget; one-time cloud consent granted'
            : 'One-time cloud consent granted (cloud fallback after on-device escalation)',
      };
    }

    if (!isDeviceModelAvailable) {
      return {
        mode: InferenceMode.ONLY_ON_DEVICE,
        needsConsent: true,
        reason: 'On-device model unavailable; consent required for cloud fallback',
      };
    }

    if (payloadLength > limit) {
      return {
        mode: InferenceMode.ONLY_ON_DEVICE,
        needsConsent: true,
        reason: 'Payload exceeds on-device budget; consent required for cloud escalation',
      };
    }

    // Standard private execution
    return {
      mode: InferenceMode.ONLY_ON_DEVICE,
      needsConsent: false,
      reason: 'Private mode: Strict on-device execution',
    };
  }

  // 2. Auto Mode (Optional setting, off by default)
  if (hasCloudConsent) {
    return {
      mode: isDeviceModelAvailable ? InferenceMode.ONLY_IN_CLOUD : InferenceMode.PREFER_IN_CLOUD,
      needsConsent: false,
      reason: 'Auto mode: Cloud execution with consent',
    };
  }

  if (payloadLength <= limit && isDeviceModelAvailable) {
    return {
      mode: InferenceMode.PREFER_ON_DEVICE,
      needsConsent: false,
      reason: 'Auto mode: Payload within local budget and device available',
    };
  }

  return {
    mode: InferenceMode.PREFER_ON_DEVICE,
    needsConsent: true,
    reason: 'Auto mode: Threshold exceeded; cloud notification required',
  };
}
