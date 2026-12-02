import type { IncomingMessage, ServerResponse } from 'node:http';
import { GoogleGenAI, ThinkingLevel } from '@google/genai';

export const config = {
  maxDuration: 60,
};

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_DURATION_MS = 50000;
const PER_ATTEMPT_TIMEOUT_MS = 22000;
const RETRY_PASS_DELAY_MS = 2000;
const DEFAULT_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];
const TRANSIENT_STATUS_CODES = new Set([429, 503, 504]);

interface ApiRequest extends IncomingMessage {
  body?: unknown;
}

interface ApiResponse extends ServerResponse {
  status?: (code: number) => ApiResponse;
  json?: (data: unknown) => void;
}

interface GeminiRequestBody {
  model?: unknown;
  contents?: unknown;
  systemInstruction?: unknown;
  generationConfig?: unknown;
}

function sendJson(res: ApiResponse, statusCode: number, data: unknown): void {
  if (typeof res.status === 'function' && typeof res.json === 'function') {
    const statusRes = res.status(statusCode);
    if (typeof statusRes?.json === 'function') {
      statusRes.json(data);
      return;
    }
  }
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(data));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getApiKey(): string | null {
  const candidates = [
    process.env.GEMINI_API_KEY,
    process.env.GOOGLE_API_KEY,
    process.env.API_KEY,
  ];
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (trimmed && trimmed !== 'MY_GEMINI_API_KEY' && trimmed !== 'your_key_here') {
      return trimmed;
    }
  }
  return null;
}

function getModelList(requestedModel?: unknown): string[] {
  const envModels = process.env.GEMINI_MODELS
    ?.split(',')
    .map((m) => m.trim())
    .filter(Boolean);

  if (envModels && envModels.length > 0) {
    return envModels;
  }

  if (typeof requestedModel === 'string' && requestedModel.trim()) {
    const trimmed = requestedModel.trim();
    if (!DEFAULT_MODELS.includes(trimmed)) {
      return [trimmed, ...DEFAULT_MODELS];
    }
  }

  return [...DEFAULT_MODELS];
}

function buildModelConfig(
  activeModel: string,
  baseConfig: Record<string, unknown>,
  includeThinking: boolean,
): Record<string, unknown> {
  const nextConfig: Record<string, unknown> = { ...baseConfig };

  if (!includeThinking) {
    delete nextConfig.thinkingConfig;
    return nextConfig;
  }

  const lowestLevel = activeModel.startsWith('gemini-4')
    ? ThinkingLevel.LOW
    : ThinkingLevel.MINIMAL;

  nextConfig.thinkingConfig = {
    thinkingLevel: lowestLevel,
  };

  return nextConfig;
}

async function readJsonBodyWithLimit(req: ApiRequest): Promise<
  | { ok: true; body: GeminiRequestBody }
  | { ok: false; status: number; error: string }
> {
  const headerLength = req.headers['content-length'];
  if (typeof headerLength === 'string') {
    const parsedLength = Number(headerLength);
    if (Number.isFinite(parsedLength) && parsedLength > MAX_BODY_BYTES) {
      return { ok: false, status: 413, error: 'Request body exceeds 4 MB limit' };
    }
  }

  if (req.body !== undefined) {
    if (typeof req.body === 'string') {
      if (Buffer.byteLength(req.body, 'utf8') > MAX_BODY_BYTES) {
        return { ok: false, status: 413, error: 'Request body exceeds 4 MB limit' };
      }
      try {
        return { ok: true, body: JSON.parse(req.body) as GeminiRequestBody };
      } catch {
        return { ok: false, status: 400, error: 'Invalid JSON request body' };
      }
    }

    if (typeof req.body === 'object' && req.body !== null) {
      const approxBytes = Buffer.byteLength(JSON.stringify(req.body), 'utf8');
      if (approxBytes > MAX_BODY_BYTES) {
        return { ok: false, status: 413, error: 'Request body exceeds 4 MB limit' };
      }
      return { ok: true, body: req.body as GeminiRequestBody };
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_BODY_BYTES) {
      return { ok: false, status: 413, error: 'Request body exceeds 4 MB limit' };
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    return { ok: false, status: 400, error: 'Request body is empty' };
  }

  try {
    return { ok: true, body: JSON.parse(raw) as GeminiRequestBody };
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON request body' };
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const timeoutError = new Error(`Request timed out after ${ms}ms`) as Error & {
        status?: number;
        isTimeout?: boolean;
      };
      timeoutError.status = 504;
      timeoutError.isTimeout = true;
      reject(timeoutError);
    }, ms);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

function classifyError(err: unknown): {
  status: number;
  message: string;
} {
  const e = err as {
    status?: number;
    code?: number | string;
    message?: string;
    error?: { code?: number; message?: string };
    isTimeout?: boolean;
  };

  if (e?.isTimeout) {
    return { status: 504, message: e.message || 'Request timed out' };
  }

  let status =
    typeof e?.status === 'number'
      ? e.status
      : typeof e?.error?.code === 'number'
        ? e.error.code
        : typeof e?.code === 'number'
          ? e.code
          : 500;

  const message = e?.error?.message || e?.message || String(err);

  if (status === 500 && typeof message === 'string') {
    const match = message.match(/"code"\s*:\s*(\d{3})/);
    if (match) {
      status = Number(match[1]);
    }
  }

  return { status, message };
}

async function generateWithModel(
  ai: GoogleGenAI,
  activeModel: string,
  contents: unknown,
  baseConfig: Record<string, unknown>,
  deadline: number,
) {
  const remainingBeforeAttempt = deadline - Date.now();
  const attemptTimeoutMs = Math.min(PER_ATTEMPT_TIMEOUT_MS, remainingBeforeAttempt);

  const configWithThinking = buildModelConfig(activeModel, baseConfig, true);

  try {
    return await withTimeout(
      ai.models.generateContent({
        model: activeModel,
        contents: contents as Parameters<GoogleGenAI['models']['generateContent']>[0]['contents'],
        config: configWithThinking as Parameters<GoogleGenAI['models']['generateContent']>[0]['config'],
      }),
      attemptTimeoutMs,
    );
  } catch (err) {
    const info = classifyError(err);
    if (info.status !== 400) {
      throw err;
    }

    console.error(
      `[Maths Helper /api/gemini] Model ${activeModel} returned 400 with thinkingConfig; retrying once without thinkingConfig:`,
      info.message,
    );

    const remainingForRetry = deadline - Date.now();
    if (remainingForRetry <= 1000) {
      throw err;
    }

    const retryTimeoutMs = Math.min(PER_ATTEMPT_TIMEOUT_MS, remainingForRetry);
    const configWithoutThinking = buildModelConfig(activeModel, baseConfig, false);

    return await withTimeout(
      ai.models.generateContent({
        model: activeModel,
        contents: contents as Parameters<GoogleGenAI['models']['generateContent']>[0]['contents'],
        config: configWithoutThinking as Parameters<GoogleGenAI['models']['generateContent']>[0]['config'],
      }),
      retryTimeoutMs,
    );
  }
}

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    sendJson(res, 405, { ok: false, error: 'Method not allowed', retryable: false });
    return;
  }

  const parsedBody = await readJsonBodyWithLimit(req);
  if (!parsedBody.ok) {
    sendJson(res, parsedBody.status, {
      ok: false,
      error: parsedBody.error,
      retryable: false,
    });
    return;
  }

  const apiKey = getApiKey();
  if (!apiKey) {
    console.error('[Maths Helper /api/gemini] Missing GEMINI_API_KEY in server environment');
    sendJson(res, 500, {
      ok: false,
      error: 'Server configuration error',
      retryable: false,
    });
    return;
  }

  const { model, contents, systemInstruction, generationConfig } = parsedBody.body;
  if (!contents) {
    sendJson(res, 400, {
      ok: false,
      error: 'Missing contents in request body',
      retryable: false,
    });
    return;
  }

  const extraConfig =
    generationConfig && typeof generationConfig === 'object'
      ? { ...(generationConfig as Record<string, unknown>) }
      : {};

  const baseConfig: Record<string, unknown> = {
    ...extraConfig,
  };
  if (typeof systemInstruction === 'string' && systemInstruction.trim()) {
    baseConfig.systemInstruction = systemInstruction.trim();
  }

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  const models = getModelList(model);
  const skippedModels = new Set<string>();
  const deadline = Date.now() + MAX_TOTAL_DURATION_MS;

  let lastError: unknown;

  for (let pass = 0; pass < 2; pass++) {
    const candidates = models.filter((m) => !skippedModels.has(m));
    if (candidates.length === 0) {
      break;
    }

    let allFailedWith503Or429 = true;

    for (const activeModel of candidates) {
      if (deadline - Date.now() <= 500) {
        allFailedWith503Or429 = false;
        break;
      }

      try {
        const response = await generateWithModel(
          ai,
          activeModel,
          contents,
          baseConfig,
          deadline,
        );

        sendJson(res, 200, {
          ok: true,
          text: response.text ?? '',
          model: activeModel,
        });
        return;
      } catch (err) {
        lastError = err;
        const info = classifyError(err);
        console.error(
          `[Maths Helper /api/gemini] Model ${activeModel} error (${info.status}, pass ${pass + 1}):`,
          info.message,
        );

        if (info.status === 404) {
          skippedModels.add(activeModel);
          continue;
        }

        if (info.status === 503 || info.status === 429) {
          continue;
        }

        allFailedWith503Or429 = false;

        if (TRANSIENT_STATUS_CODES.has(info.status)) {
          continue;
        }

        // Permanent error (400 after retry-without-thinking, 401, 403, 500, etc.)
        sendJson(res, info.status, {
          ok: false,
          error: info.message,
          retryable: false,
        });
        return;
      }
    }

    const remainingCandidates = models.filter((m) => !skippedModels.has(m));
    const remainingMs = deadline - Date.now();

    if (
      pass === 0 &&
      allFailedWith503Or429 &&
      remainingCandidates.length > 0 &&
      remainingMs > RETRY_PASS_DELAY_MS + 1500
    ) {
      console.error(
        `[Maths Helper /api/gemini] All available models returned 503/429. Waiting ${RETRY_PASS_DELAY_MS}ms before final pass:`,
        remainingCandidates,
      );
      await sleep(RETRY_PASS_DELAY_MS);
      continue;
    }

    break;
  }

  const finalInfo = lastError
    ? classifyError(lastError)
    : { status: 504, message: 'Request exceeded time budget' };

  console.error('[Maths Helper /api/gemini] All model attempts exhausted:', {
    models,
    skipped404Models: Array.from(skippedModels),
    status: finalInfo.status,
    error: finalInfo.message,
  });

  sendJson(res, finalInfo.status, {
    ok: false,
    error: finalInfo.message,
    retryable: false,
  });
}
