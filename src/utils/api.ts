export interface SolutionStep {
  title: string;
  explanation: string;
  working: string;
}

export interface ExtractPageTextResponse {
  ok: true;
  isMathsPage: boolean;
  extractedText: string;
}

export interface AnalyzedQuestion {
  number: string;
  text: string;
}

export interface AnalyzePageResponse {
  ok: true;
  isMathsContent: boolean;
  methodSummary: string;
  methodGuide: string;
  examples: string[];
  questions: AnalyzedQuestion[];
}

export interface SolveQuestionResponse {
  ok: true;
  isMathsProblem: boolean;
  number: string;
  methodUsed: string;
  missingDiagramNote: string;
  steps: SolutionStep[];
  finalAnswer: string;
}

export class FriendlyRequestError extends Error {
  public readonly kind: 'OFFLINE' | 'FAILED' | 'INVALID_IMAGE' | 'IMAGE_TOO_LARGE';

  constructor(kind: 'OFFLINE' | 'FAILED' | 'INVALID_IMAGE' | 'IMAGE_TOO_LARGE') {
    super(kind);
    this.kind = kind;
  }
}

const RETRY_DELAYS_MS = [1000, 2000, 4000];
const REQUEST_TIMEOUT_MS = 30000;
const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);
const PERMANENT_HTTP_STATUSES = new Set([400, 401, 403, 404, 422]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface ErrorResponseBody {
  ok?: boolean;
  code?: string;
  retryable?: boolean;
  debugMessage?: string;
  debugDetails?: unknown;
  debugResponse?: string;
}

async function fetchWithRetry<T>(
  url: string,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    console.error('[Maths Helper] Request blocked: browser is offline');
    throw new FriendlyRequestError('OFFLINE');
  }

  const maxAttempts = RETRY_DELAYS_MS.length + 1;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      console.error('[Maths Helper] Request aborted: browser went offline');
      throw new FriendlyRequestError('OFFLINE');
    }

    const timeoutController = new AbortController();
    let timedOut = false;
    const onOuterAbort = () => timeoutController.abort();
    signal?.addEventListener('abort', onOuterAbort, { once: true });

    const timeoutId = setTimeout(() => {
      timedOut = true;
      timeoutController.abort();
    }, REQUEST_TIMEOUT_MS);

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: timeoutController.signal,
      });

      clearTimeout(timeoutId);
      signal?.removeEventListener('abort', onOuterAbort);

      const rawBody = await response.text();
      let data: (ErrorResponseBody & T) | null = null;
      try {
        data = JSON.parse(rawBody) as ErrorResponseBody & T;
      } catch {
        data = null;
      }

      if (response.ok && data && data.ok) {
        return data;
      }

      console.error('[Maths Helper] API error response:', {
        url,
        attempt: attempt + 1,
        status: response.status,
        debugMessage: data?.debugMessage,
        debugDetails: data?.debugDetails,
        rawBody,
      });

      if (response.status === 400 && data?.code === 'INVALID_IMAGE') {
        throw new FriendlyRequestError('INVALID_IMAGE');
      }
      if (response.status === 400 && data?.code === 'IMAGE_TOO_LARGE') {
        throw new FriendlyRequestError('IMAGE_TOO_LARGE');
      }

      if (PERMANENT_HTTP_STATUSES.has(response.status) || data?.retryable === false) {
        throw new FriendlyRequestError('FAILED');
      }

      const isTemporary =
        RETRYABLE_HTTP_STATUSES.has(response.status) || data?.retryable === true;

      if (isTemporary && attempt < RETRY_DELAYS_MS.length) {
        await sleep(RETRY_DELAYS_MS[attempt]);
        continue;
      }

      throw new FriendlyRequestError('FAILED');
    } catch (err) {
      clearTimeout(timeoutId);
      signal?.removeEventListener('abort', onOuterAbort);

      if (err instanceof FriendlyRequestError) {
        throw err;
      }

      if (signal?.aborted && !timedOut) {
        throw err;
      }

      console.error('[Maths Helper] Request exception:', {
        url,
        attempt: attempt + 1,
        timedOut,
        error: err instanceof Error ? err.message : String(err),
      });

      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        throw new FriendlyRequestError('OFFLINE');
      }

      if (attempt < RETRY_DELAYS_MS.length) {
        await sleep(RETRY_DELAYS_MS[attempt]);
        continue;
      }

      throw new FriendlyRequestError('FAILED');
    }
  }

  throw new FriendlyRequestError('FAILED');
}

export function extractPageText(
  imageBase64: string,
  mimeType: string,
  signal?: AbortSignal,
): Promise<ExtractPageTextResponse> {
  return fetchWithRetry<ExtractPageTextResponse>(
    '/api/extract-page-text',
    { imageBase64, mimeType },
    signal,
  );
}

export function analyzePageContent(
  combinedText: string,
  signal?: AbortSignal,
): Promise<AnalyzePageResponse> {
  return fetchWithRetry<AnalyzePageResponse>(
    '/api/analyze-page',
    { combinedText },
    signal,
  );
}

export function solveExerciseQuestion(
  params: {
    questionNumber: string;
    questionText: string;
    methodGuide?: string;
    examples?: string[];
  },
  signal?: AbortSignal,
): Promise<SolveQuestionResponse> {
  return fetchWithRetry<SolveQuestionResponse>(
    '/api/solve-question',
    params,
    signal,
  );
}
