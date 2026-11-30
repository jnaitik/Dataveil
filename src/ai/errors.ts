export type AIErrorCode =
  | 'CONFIG_MISSING'
  | 'FIREBASE_API_NOT_ENABLED'
  | 'UNSUPPORTED_BROWSER'
  | 'MODEL_DOWNLOAD_REQUIRED'
  | 'QUOTA_EXCEEDED'
  | 'APP_CHECK_FAILED'
  | 'TIMEOUT'
  | 'NETWORK_ERROR'
  | 'OFFLINE_NO_ON_DEVICE'
  | 'CONSENT_REQUIRED'
  | 'PAYLOAD_TOO_LARGE'
  | 'INVALID_REQUEST'
  | 'INVALID_OUTPUT'
  | 'UNKNOWN';

export interface DataveilError {
  code: AIErrorCode;
  title: string;
  message: string;
  actionableHint?: string;
}

export function mapAIError(err: unknown): DataveilError {
  const errName = err instanceof Error ? err.name : '';
  const rawMsg = err instanceof Error ? err.message : String(err);
  const lower = rawMsg.toLowerCase();

  // 1. Timeout errors (availability check or inference timeout)
  if (
    errName === 'TimeoutError' ||
    lower.includes('timed out') ||
    lower.includes('timeout has expired')
  ) {
    return {
      code: 'TIMEOUT',
      title: 'AI Request Timed Out',
      message: 'The model did not respond within the timeout window.',
      actionableHint: 'Click Retry to try again, check your network connection, or switch inference modes.',
    };
  }

  // 2. App Check failures
  if (rawMsg.includes('app-check') || rawMsg.includes('AppCheck') || lower.includes('app check')) {
    return {
      code: 'APP_CHECK_FAILED',
      title: 'Security Verification Required',
      message: 'App Check verification was unable to validate the client request.',
      actionableHint: 'Check your App Check configuration or reload the application.',
    };
  }

  // 3. Firebase AI Logic cloud API not enabled in Google Cloud / Firebase Console
  if (
    lower.includes('firebasevertexai.googleapis.com') ||
    lower.includes('ailogic') ||
    (lower.includes('api-not-enabled') && !lower.includes('languagemodel'))
  ) {
    return {
      code: 'FIREBASE_API_NOT_ENABLED',
      title: 'Firebase AI Logic API Not Enabled',
      message:
        'Cloud Gemini inference is blocked because the Firebase AI Logic API (firebasevertexai.googleapis.com) is not enabled in the Firebase project.',
      actionableHint:
        'Open Firebase Console → AI Logic → Click "Get started", wait a minute for propagation, and retry.',
    };
  }

  // 4. Rate limit / quota exceeded (Cloud 429) vs Chrome local token limit
  if (rawMsg.includes('quota') || rawMsg.includes('429') || rawMsg.includes('RESOURCE_EXHAUSTED')) {
    return {
      code: 'QUOTA_EXCEEDED',
      title: 'Rate Limit Reached',
      message: 'The AI request limit was reached. Please wait a moment before trying again.',
      actionableHint: 'Wait 30-60 seconds before submitting another request.',
    };
  }

  if (
    errName === 'QuotaExceededError' ||
    lower.includes('too large') ||
    lower.includes('too many tokens') ||
    lower.includes('context length')
  ) {
    return {
      code: 'PAYLOAD_TOO_LARGE',
      title: 'Summary Exceeds On-Device Window',
      message: 'The statistical summary was too large for the local browser model window.',
      actionableHint:
        'Exclude non-essential columns in "What the AI Will See" or approve one-time cloud escalation.',
    };
  }

  // 5. Chrome Gemini Nano / Prompt API unavailable
  if (rawMsg.includes('LanguageModel') || rawMsg.includes('not supported') || rawMsg.includes('availability')) {
    return {
      code: 'UNSUPPORTED_BROWSER',
      title: 'On-Device AI Unavailable',
      message: 'Your browser does not currently support or enable Chrome Gemini Nano on-device inference.',
      actionableHint: 'Open chrome://flags/#prompt-api-for-gemini-nano, enable it, and relaunch Chrome.',
    };
  }

  if (lower.includes('downloadable') || lower.includes('downloading')) {
    return {
      code: 'MODEL_DOWNLOAD_REQUIRED',
      title: 'Model Downloading',
      message: 'The on-device Gemini Nano model is still downloading or needs activation in Chrome.',
      actionableHint: 'Visit chrome://components to inspect "Optimization Guide On Device Model" progress, or retry in Cloud Consent mode.',
    };
  }

  // 6. Invalid AI output (JSON parse / schema mismatch)
  if (
    lower.includes('valid chart recommendation') ||
    lower.includes('could not parse') ||
    lower.includes('invalid operation') ||
    lower.includes('empty response') ||
    lower.includes('schema columns')
  ) {
    return {
      code: 'INVALID_OUTPUT',
      title: 'Could Not Structure AI Output',
      message: rawMsg || 'The model output could not be parsed cleanly into the expected format.',
      actionableHint: 'Click Retry to run again, or use deterministic fallback controls below.',
    };
  }

  // 7. Offline / Network failures
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return {
      code: 'OFFLINE_NO_ON_DEVICE',
      title: 'Offline and On-Device Unavailable',
      message: 'You are offline, and cloud AI inference cannot reach Google servers.',
      actionableHint: 'Reconnect to the internet for cloud AI or continue using deterministic profiling and Manual Query Builder offline.',
    };
  }

  if (
    lower.includes('failed to fetch') ||
    lower.includes('networkerror') ||
    lower.includes('fetch-error') ||
    lower.includes('network')
  ) {
    return {
      code: 'NETWORK_ERROR',
      title: 'Cloud Connection Error',
      message: 'Could not reach Firebase AI Logic services due to a network or API configuration error.',
      actionableHint: 'Check your internet connection and browser console details, then click Retry.',
    };
  }

  // 8. HTTP 400 / 403 / 404 from cloud endpoint
  if (lower.includes('[400') || lower.includes('[403') || lower.includes('[404')) {
    const cleanSummary = rawMsg.replace(/https?:\/\/\S+/g, '[endpoint]').slice(0, 180);
    return {
      code: 'INVALID_REQUEST',
      title: 'Cloud AI Request Rejected',
      message: cleanSummary || 'The Firebase AI service rejected the request.',
      actionableHint: 'Verify Firebase AI Logic configuration and API key referrer restrictions, then retry.',
    };
  }

  return {
    code: 'UNKNOWN',
    title: 'Inference Interrupted',
    message: rawMsg ? rawMsg.slice(0, 180) : 'An unexpected issue occurred while processing the request.',
    actionableHint: 'Click Retry, switch inference mode, or inspect Under the Hood for details.',
  };
}
