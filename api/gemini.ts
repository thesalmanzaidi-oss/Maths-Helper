import type { IncomingMessage, ServerResponse } from 'node:http';
import { GoogleGenAI } from '@google/genai';

export const config = {
  maxDuration: 60,
};

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 55000;
const DEFAULT_MODEL = 'gemini-2.5-flash';
const FALLBACK_MODEL = 'gemini-3.1-flash-lite';
const RETRYABLE_STATUS_CODES = new Set([429, 503, 504]);
const PERMANENT_STATUS_CODES = new Set([400, 401, 403, 404, 500]);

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
  retryable: boolean;
  message: string;
} {
  const e = err as {
    status?: number;
    code?: number | string;
    message?: string;
    error?: { code?: number; message?: string };
    isTimeout?: boolean;
  };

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

  if (e?.isTimeout) {
    return { status: 504, retryable: true, message };
  }

  if (PERMANENT_STATUS_CODES.has(status)) {
    return { status, retryable: false, message };
  }

  if (RETRYABLE_STATUS_CODES.has(status)) {
    return { status, retryable: true, message };
  }

  return { status: 500, retryable: false, message };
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

  const requestedModel =
    typeof model === 'string' && model.trim() ? model.trim() : DEFAULT_MODEL;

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

  const modelsToTry =
    requestedModel === DEFAULT_MODEL
      ? [DEFAULT_MODEL, FALLBACK_MODEL]
      : [requestedModel];

  let lastError: unknown;

  for (let i = 0; i < modelsToTry.length; i++) {
    const activeModel = modelsToTry[i];
    const modelConfig = { ...baseConfig };

    // Only pass thinkingBudget on Gemini 2.5 models
    if (activeModel !== DEFAULT_MODEL && 'thinkingConfig' in modelConfig) {
      delete modelConfig.thinkingConfig;
    }

    try {
      const response = await withTimeout(
        ai.models.generateContent({
          model: activeModel,
          contents: contents as Parameters<GoogleGenAI['models']['generateContent']>[0]['contents'],
          config: modelConfig as Parameters<GoogleGenAI['models']['generateContent']>[0]['config'],
        }),
        REQUEST_TIMEOUT_MS,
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
      console.error(`[Maths Helper /api/gemini] Model ${activeModel} error (${info.status}):`, info.message);

      const canFallback =
        (info.status === 404 || info.status === 429 || info.status === 503) &&
        i < modelsToTry.length - 1;
      if (!canFallback) {
        sendJson(res, info.status, {
          ok: false,
          error: info.message,
          retryable: info.retryable,
        });
        return;
      }
    }
  }

  const fallbackInfo = classifyError(lastError);
  console.error('[Maths Helper /api/gemini] All model attempts failed:', fallbackInfo.message);
  sendJson(res, fallbackInfo.status, {
    ok: false,
    error: fallbackInfo.message,
    retryable: fallbackInfo.retryable,
  });
}
