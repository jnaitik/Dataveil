import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import * as aiClientModule from '../ai/aiClient';
import { checkDeviceModelAvailability } from '../ai/guard';
import { buildAiPayload } from '../ai/payload';
import { mapAIError } from '../ai/errors';
import { routeInference } from '../ai/router';
import { extractJsonFromAiResponse, validateAndMaterializeChartProposals } from '../ai/schemas';
import { buildDeterministicFallbackCharts, generateDefaultCharts } from '../csv/chartSpecs';
import { normalizeSdkInferenceSource } from '../ai/hybridRunner';
import { profileCsvData } from '../csv/profiler';
import { parseAndProfileCsv } from '../csv/parserClient';
import { SAMPLE_DATASETS } from '../data/sampleDatasets';
import { ExplainTab } from '../features/explain/ExplainTab';
import { SuggestedChartsTab } from '../features/charts/SuggestedChartsTab';
import { AskTab } from '../features/ask/AskTab';
import { InferenceMode } from 'firebase/ai';

function buildSalesProfile() {
  return profileCsvData(
    'sales.csv',
    ['Date', 'Region', 'Category', 'Units_Sold', 'Revenue', 'CustomerEmail'],
    [
      ['2026-01-01', 'North', 'Hardware', '10', '1000', 'alice@example.com'],
      ['2026-01-02', 'South', 'Software', '20', '2500', 'bob@example.com'],
      ['2026-01-03', 'East', 'Hardware', '15', '1500', 'carol@example.com'],
      ['2026-01-04', 'West', 'Services', '25', '3000', 'dave@example.com'],
    ],
    512
  );
}

describe('Hybrid AI Reliability, Timeout, Consent & Fallback Tests (Mocked SDK / Prompt API)', () => {
  const originalLangModel = (window as unknown as { LanguageModel?: unknown }).LanguageModel;

  beforeEach(() => {
    vi.restoreAllMocks();
    Object.assign(navigator, {
      clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    (window as unknown as { LanguageModel?: unknown }).LanguageModel = originalLangModel;
    vi.restoreAllMocks();
  });

  it('Scenario 1: Handles Prompt API availability timeout cleanly instead of hanging infinitely', async () => {
    // Mock window.LanguageModel.availability that NEVER settles
    (window as unknown as { LanguageModel: unknown }).LanguageModel = {
      availability: vi.fn(() => new Promise<string>(() => {})),
    };

    const status = await checkDeviceModelAvailability({ timeoutMs: 30 });
    expect(status).toBe('unavailable');
  });

  it('Scenario 2: Recognizes Chrome Prompt API "available" and "readily" statuses cleanly', async () => {
    (window as unknown as { LanguageModel: unknown }).LanguageModel = {
      availability: vi.fn().mockResolvedValue('available'),
    };
    expect(await checkDeviceModelAvailability()).toBe('available');

    (window as unknown as { LanguageModel: unknown }).LanguageModel = {
      availability: vi.fn().mockResolvedValue('readily'),
    };
    expect(await checkDeviceModelAvailability()).toBe('available');
  });

  it('Scenario 3: Normalizes Firebase SDK lowercase "on_device" and "in_cloud" provenance accurately', () => {
    expect(normalizeSdkInferenceSource('on_device', InferenceMode.ONLY_IN_CLOUD)).toBe('ON_DEVICE');
    expect(normalizeSdkInferenceSource('in_cloud', InferenceMode.ONLY_ON_DEVICE)).toBe('IN_CLOUD');
    expect(normalizeSdkInferenceSource(undefined, InferenceMode.ONLY_ON_DEVICE)).toBe('ON_DEVICE');
    expect(normalizeSdkInferenceSource(undefined, InferenceMode.PREFER_IN_CLOUD)).toBe('IN_CLOUD');
  });

  it('Scenario 4: Optimizes Retail Intelligence payload within 4,000-char on-device budget while excluding PII and PII findings', async () => {
    const retail = SAMPLE_DATASETS.find((d) => d.id === 'retail-intelligence')!;
    const profile = await parseAndProfileCsv(retail.csvContent, 'retail-intelligence.csv', retail.csvContent.length);
    const payload = buildAiPayload(profile, { includeTopValues: false, excludePiiByDefault: true });

    // Optimized summary should stay comfortably below 4000 chars even with Ask prompt wrapper
    expect(payload.length).toBeLessThan(2500);
    // Strict PII exclusion
    expect(payload).not.toContain('client_1@enterprise-demo.com');
    expect(payload).not.toContain('4532750000000000');
    expect(payload).toContain('customer_email (PII Flag)');
    expect(payload).toContain('payment_card (PII Flag)');
    // Findings on excluded PII column (payment_card skewness) must NOT leak either
    expect(payload).not.toContain('SKEWED_DISTRIBUTION on "payment_card"');
  });

  it('Scenario 5: AskTab uses real mocked Gemini Nano ("on_device") without consent card when device is available and within budget', async () => {
    (window as unknown as { LanguageModel: unknown }).LanguageModel = {
      availability: vi.fn().mockResolvedValue('available'),
    };

    const generateMock = vi.fn().mockResolvedValue({
      response: {
        text: () => JSON.stringify({ type: 'groupBy', groupColumn: 'region', targetColumn: 'revenue', aggregate: 'sum' }),
        inferenceSource: 'on_device',
      },
    });
    vi.spyOn(aiClientModule, 'createModelInstance').mockReturnValue({
      generateContent: generateMock,
    } as unknown as aiClientModule.GenerativeModel);

    const onLogUpdate = vi.fn();
    render(<AskTab profile={buildSalesProfile()} preferredMode="private" onLogUpdate={onLogUpdate} />);

    fireEvent.change(screen.getByPlaceholderText(/Top 5 categories/i), {
      target: { value: 'Total revenue by region' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));

    // Case-insensitive "region"/"revenue" mapped cleanly to exact deterministic sum
    await waitFor(() => {
      expect(screen.getByText('Executed Operation')).toBeInTheDocument();
      expect(screen.getByText('On your device')).toBeInTheDocument();
      expect(screen.getByText('North')).toBeInTheDocument();
    });

    expect(screen.queryByText('Cloud Inference Consent Required')).not.toBeInTheDocument();
    expect(onLogUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceReturned: 'ON_DEVICE',
        consentGranted: false,
      })
    );
  });

  it('Scenario 6: AskTab enforces consent when >4000 char prompt or device unavailable; Cancel triggers ZERO cloud calls; Grant initiates cloud call', async () => {
    // Device is available, but over-budget prompt (>4000 chars) STILL forces consent
    const overBudgetDecision = routeInference({
      userSetting: 'private',
      payloadLength: 4500,
      hasCloudConsent: false,
      isDeviceModelAvailable: true,
    });
    expect(overBudgetDecision.needsConsent).toBe(true);
    expect(overBudgetDecision.reason).toContain('budget');

    // Device unavailable in AskTab UI -> ConsentCard shown
    (window as unknown as { LanguageModel: unknown }).LanguageModel = undefined;
    const generateMock = vi.fn().mockResolvedValue({
      response: {
        text: () => '{"type":"sum","targetColumn":"Revenue"}',
        inferenceSource: 'in_cloud',
      },
    });
    vi.spyOn(aiClientModule, 'createModelInstance').mockReturnValue({
      generateContent: generateMock,
    } as unknown as aiClientModule.GenerativeModel);

    const onLogUpdate = vi.fn();
    render(<AskTab profile={buildSalesProfile()} preferredMode="private" onLogUpdate={onLogUpdate} />);

    fireEvent.change(screen.getByPlaceholderText(/Top 5 categories/i), {
      target: { value: 'Total revenue' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));

    await waitFor(() => {
      expect(screen.getByText('Cloud Inference Consent Required')).toBeInTheDocument();
    });

    // Click Cancel -> ConsentCard disappears and ZERO generateContent calls occurred
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText('Cloud Inference Consent Required')).not.toBeInTheDocument();
    expect(generateMock).not.toHaveBeenCalled();

    // Ask again, grant one-time consent -> cloud inference runs & succeeds cleanly
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
    await waitFor(() => {
      expect(screen.getByText('Cloud Inference Consent Required')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Use cloud for this request (one time)' }));
    await waitFor(() => {
      expect(screen.getByText('8,000')).toBeInTheDocument();
      expect(screen.getByText('In the cloud')).toBeInTheDocument();
    });

    expect(generateMock).toHaveBeenCalledTimes(1);
    expect(onLogUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceReturned: 'IN_CLOUD',
        consentGranted: true,
      })
    );
  });

  it('Scenario 7: AskTab resets loading state on Firebase API / network failure and lets user Retry cleanly', async () => {
    (window as unknown as { LanguageModel: unknown }).LanguageModel = undefined;

    const generateMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("AI: The Firebase AI SDK requires ('firebasevertexai.googleapis.com') to be enabled (ai/api-not-enabled)"))
      .mockResolvedValueOnce({
        response: {
          text: () => '{"type":"count"}',
          inferenceSource: 'in_cloud',
        },
      });

    vi.spyOn(aiClientModule, 'createModelInstance').mockReturnValue({
      generateContent: generateMock,
    } as unknown as aiClientModule.GenerativeModel);

    render(<AskTab profile={buildSalesProfile()} preferredMode="auto" onLogUpdate={vi.fn()} />);

    fireEvent.change(screen.getByPlaceholderText(/Top 5 categories/i), {
      target: { value: 'How many records' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));

    await waitFor(() => {
      expect(screen.getByText('Cloud Inference Consent Required')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Use cloud for this request (one time)' }));

    // First attempt fails -> loading resets & actionable Firebase error shown
    await waitFor(() => {
      expect(screen.getByText('Firebase AI Logic API Not Enabled')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: 'Ask' })).not.toBeDisabled();

    // Retry -> triggers consent card again (still respects one-time consent!) -> approve -> succeeds cleanly!
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(screen.getByText('Cloud Inference Consent Required')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Use cloud for this request (one time)' }));
    await waitFor(() => {
      expect(screen.getByText('Executed Operation')).toBeInTheDocument();
      expect(screen.getByText('4')).toBeInTheDocument();
    });
    expect(screen.queryByText('Firebase AI Logic API Not Enabled')).not.toBeInTheDocument();
  });

  it('Scenario 8: ExplainTab resets loading state after hanging availability or cloud failure and renders Retry without stuck skeleton', async () => {
    // Availability hangs infinitely -> times out after default check or quick mocked unavailable
    (window as unknown as { LanguageModel: unknown }).LanguageModel = {
      availability: vi.fn().mockRejectedValue(new Error('Prompt API stuck')),
    };

    const generateMock = vi.fn().mockRejectedValue(new Error('Failed to fetch endpoint'));
    vi.spyOn(aiClientModule, 'createModelInstance').mockReturnValue({
      generateContent: generateMock,
    } as unknown as aiClientModule.GenerativeModel);

    render(<ExplainTab profile={buildSalesProfile()} preferredMode="private" onLogUpdate={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Explain Dataset' }));

    await waitFor(() => {
      expect(screen.getByText('Cloud Inference Consent Required')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Use cloud for this request (one time)' }));

    await waitFor(() => {
      expect(screen.getByText('Cloud Connection Error')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    });

    // Loading state MUST be reset
    expect(screen.getByRole('button', { name: 'Explain Dataset' })).not.toBeDisabled();
    expect(screen.queryByText('Generating Explanation...')).not.toBeInTheDocument();
  });

  it('Scenario 9: ExplainTab cancellation aborts cleanly and resets "Generating Explanation..." state immediately', async () => {
    (window as unknown as { LanguageModel: unknown }).LanguageModel = {
      availability: vi.fn().mockResolvedValue('available'),
    };

    const neverResolving = vi.fn(
      (_prompt: string, opts?: { signal?: AbortSignal }) =>
        new Promise<never>((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        })
    );

    vi.spyOn(aiClientModule, 'createModelInstance').mockReturnValue({
      generateContent: neverResolving,
    } as unknown as aiClientModule.GenerativeModel);

    render(<ExplainTab profile={buildSalesProfile()} preferredMode="private" onLogUpdate={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Explain Dataset' }));

    await waitFor(() => {
      expect(screen.getByText('Generating Explanation...')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Cancel/i })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /Cancel/i }));

    await waitFor(() => {
      expect(screen.getByText(/Analysis generation was cancelled by user/i)).toBeInTheDocument();
      expect(screen.queryByText('Generating Explanation...')).not.toBeInTheDocument();
    });
  });

  it('Scenario 10: SuggestedChartsTab validates AI JSON (even prose-wrapped & case-mismatched) and rejects invalid output to honest local fallback', async () => {
    // 1. Unit check: case-insensitive yAxisColumn & prose-wrapped JSON extraction
    const proseWrapped = `Here are suggested visualizations:\n[{"title":"Rev by Reg","description":"desc","type":"bar","xAxisColumn":"region","yAxisColumn":"revenue","aggregate":"sum"}]\nHope this helps!`;
    const extracted = extractJsonFromAiResponse<Array<{ xAxisColumn: string; yAxisColumn?: string; type: 'bar'; title: string; description: string; aggregate?: 'sum' }>>(proseWrapped);
    expect(extracted?.length).toBe(1);
    const materialized = validateAndMaterializeChartProposals(extracted!, buildSalesProfile());
    expect(materialized.length).toBe(1);
    expect(materialized[0].data.find((d) => d.label === 'North')?.value).toBe(1000);

    // 2. Component test: Gemini returns malformed text -> removes "Synthesizing Ideas...", shows error + Retry, marks fallback as Local deterministic (NOT IN_CLOUD)
    (window as unknown as { LanguageModel: unknown }).LanguageModel = undefined;
    const generateMock = vi.fn().mockResolvedValue({
      response: {
        text: () => 'Sorry, I could not generate JSON charts.',
        inferenceSource: 'in_cloud',
      },
    });
    vi.spyOn(aiClientModule, 'createModelInstance').mockReturnValue({
      generateContent: generateMock,
    } as unknown as aiClientModule.GenerativeModel);

    const onLogUpdate = vi.fn();
    render(<SuggestedChartsTab profile={buildSalesProfile()} preferredMode="private" onLogUpdate={onLogUpdate} />);

    fireEvent.click(screen.getByRole('button', { name: 'Suggest AI Charts' }));
    await waitFor(() => {
      expect(screen.getByText('Cloud Inference Consent Required')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Use cloud for this request (one time)' }));

    await waitFor(() => {
      expect(screen.getByText('Could Not Structure AI Output')).toBeInTheDocument();
      expect(screen.getByText('Local deterministic (No AI)')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    });

    // Must NOT claim IN_CLOUD or ON_DEVICE success
    expect(screen.queryByText('In the cloud')).not.toBeInTheDocument();
    expect(screen.queryByText('Synthesizing Ideas...')).not.toBeInTheDocument();
    expect(onLogUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceReturned: 'ERROR',
      })
    );
  });

  it('Scenario 11: mapAIError clearly classifies Firebase API-not-enabled, Timeout, and Network errors', () => {
    const apiErr = mapAIError(
      new Error("The Firebase AI SDK requires the Firebase AI API ('firebasevertexai.googleapis.com') (ai/api-not-enabled)")
    );
    expect(apiErr.code).toBe('FIREBASE_API_NOT_ENABLED');

    const timeoutErr = mapAIError(new DOMException('Request timed out after 30s.', 'TimeoutError'));
    expect(timeoutErr.code).toBe('TIMEOUT');

    const netErr = mapAIError(new Error('Failed to fetch'));
    expect(netErr.code).toBe('NETWORK_ERROR');
  });

  it('Scenario 12: generateWithTimeout aborts underlying request when external AbortSignal triggers or timeout elapses', async () => {
    vi.useFakeTimers();

    const abortAwareModel = {
      generateContent: vi.fn((_p: string, opts?: { signal?: AbortSignal }) => {
        return new Promise((_res, rej) => {
          opts?.signal?.addEventListener('abort', () => {
            rej(new DOMException('Aborted', 'AbortError'));
          });
        });
      }),
    } as unknown as aiClientModule.GenerativeModel;

    const controller = new AbortController();
    const p1 = aiClientModule.generateWithTimeout(abortAwareModel, 'hi', {
      timeoutMs: 5000,
      signal: controller.signal,
    });
    expect(abortAwareModel.generateContent).toHaveBeenCalledWith(
      'hi',
      expect.objectContaining({
        signal: expect.any(AbortSignal),
        timeout: 5000,
      })
    );
    controller.abort();
    await expect(p1).rejects.toThrow(/aborted|cancelled/i);

    const p2 = aiClientModule.generateWithTimeout(abortAwareModel, 'hi', {
      timeoutMs: 1000,
    });
    const handledP2 = p2.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1100);
    const err2 = await handledP2;
    expect(err2).toBeInstanceOf(DOMException);
    expect((err2 as DOMException).name).toBe('TimeoutError');
  });

  it('Scenario 13: SuggestedChartsTab renders validated AI chart recommendations with authentic IN_CLOUD provenance', async () => {
    (window as unknown as { LanguageModel: unknown }).LanguageModel = undefined;

    const validAiCharts = JSON.stringify([
      {
        title: 'AI Suggested: Revenue by Region',
        description: 'Sum of Revenue per Region',
        type: 'bar',
        xAxisColumn: 'Region',
        yAxisColumn: 'Revenue',
        aggregate: 'sum',
      },
    ]);

    const generateMock = vi.fn().mockResolvedValue({
      response: {
        text: () => validAiCharts,
        inferenceSource: 'in_cloud',
      },
    });
    vi.spyOn(aiClientModule, 'createModelInstance').mockReturnValue({
      generateContent: generateMock,
    } as unknown as aiClientModule.GenerativeModel);

    const onLogUpdate = vi.fn();
    render(<SuggestedChartsTab profile={buildSalesProfile()} preferredMode="private" onLogUpdate={onLogUpdate} />);

    fireEvent.click(screen.getByRole('button', { name: 'Suggest AI Charts' }));
    await waitFor(() => {
      expect(screen.getByText('Cloud Inference Consent Required')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Use cloud for this request (one time)' }));
    await waitFor(() => {
      expect(screen.getByText('AI Suggested: Revenue by Region')).toBeInTheDocument();
      expect(screen.getByText('In the cloud')).toBeInTheDocument();
    });

    expect(onLogUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceReturned: 'IN_CLOUD',
        consentGranted: true,
      })
    );
  });

  it('Scenario 14: ExplainTab succeeds with mocked Gemini Nano ("on_device") without cloud escalation', async () => {
    (window as unknown as { LanguageModel: unknown }).LanguageModel = {
      availability: vi.fn().mockResolvedValue('available'),
    };
    const generateMock = vi.fn().mockResolvedValue({
      response: {
        text: () => '### Overview\nFour retail rows across North, South, East, and West.',
        inferenceSource: 'on_device',
      },
    });
    vi.spyOn(aiClientModule, 'createModelInstance').mockReturnValue({
      generateContent: generateMock,
    } as unknown as aiClientModule.GenerativeModel);

    const onLogUpdate = vi.fn();
    render(<ExplainTab profile={buildSalesProfile()} preferredMode="private" onLogUpdate={onLogUpdate} />);

    fireEvent.click(screen.getByRole('button', { name: 'Explain Dataset' }));
    await waitFor(() => {
      expect(screen.getByText(/Four retail rows across North/i)).toBeInTheDocument();
      expect(screen.getByText('On your device')).toBeInTheDocument();
    });
    expect(screen.queryByText('Cloud Inference Consent Required')).not.toBeInTheDocument();
    expect(onLogUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceReturned: 'ON_DEVICE',
        consentGranted: false,
      })
    );
  });

  it('Scenario 15: ExplainTab routes to PREFER_IN_CLOUD when user grants consent after on-device timeout', async () => {
    (window as unknown as { LanguageModel: unknown }).LanguageModel = {
      availability: vi.fn().mockResolvedValue('available'),
    };

    const createSpy = vi
      .spyOn(aiClientModule, 'createModelInstance')
      .mockImplementation((opts) => {
        if (opts?.mode === InferenceMode.ONLY_ON_DEVICE) {
          return {
            generateContent: vi.fn().mockRejectedValue(
              new DOMException('AI inference request timed out after 30s.', 'TimeoutError')
            ),
          } as unknown as aiClientModule.GenerativeModel;
        }
        return {
          generateContent: vi.fn().mockResolvedValue({
            response: {
              text: () => '### Cloud Overview\nSmall 6-row sales table.',
              inferenceSource: 'in_cloud',
            },
          }),
        } as unknown as aiClientModule.GenerativeModel;
      });

    const timeoutProfile = { ...buildSalesProfile(), fileName: 'sales-timeout-test.csv' };
    const onLogUpdate = vi.fn();
    render(<ExplainTab profile={timeoutProfile} preferredMode="private" onLogUpdate={onLogUpdate} />);

    fireEvent.click(screen.getByRole('button', { name: 'Explain Dataset' }));
    await waitFor(() => {
      expect(screen.getByText('Cloud Inference Consent Required')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Use cloud for this request (one time)' }));
    await waitFor(() => {
      expect(screen.getByText(/Small 6-row sales table/i)).toBeInTheDocument();
      expect(screen.getByText('In the cloud')).toBeInTheDocument();
    });

    expect(createSpy).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ mode: InferenceMode.ONLY_ON_DEVICE })
    );
    expect(createSpy).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ mode: InferenceMode.ONLY_IN_CLOUD })
    );
  });

  it('Scenario 16: Default, fallback, and AI chart specs never plot PII columns such as payment_card', async () => {
    const retail = SAMPLE_DATASETS.find((d) => d.id === 'retail-intelligence')!;
    const profile = await parseAndProfileCsv(retail.csvContent, 'retail-intelligence.csv', retail.csvContent.length);

    const defaults = generateDefaultCharts(profile);
    const fallbacks = buildDeterministicFallbackCharts(profile);
    const rejectedAiPii = validateAndMaterializeChartProposals(
      [
        {
          title: 'Unsafe Card Sum',
          description: 'Should be rejected',
          type: 'bar',
          xAxisColumn: 'region',
          yAxisColumn: 'payment_card',
          aggregate: 'sum',
        },
      ],
      profile
    );

    expect(rejectedAiPii.length).toBe(0);
    for (const c of [...defaults, ...fallbacks]) {
      expect(c.xAxisLabel).not.toBe('payment_card');
      expect(c.yAxisLabel).not.toBe('payment_card');
      expect(c.xAxisLabel).not.toBe('customer_email');
      expect(c.yAxisLabel).not.toBe('customer_email');
    }
  });
});
