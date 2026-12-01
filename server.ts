import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, Type } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = 3000;
const MODEL_CANDIDATES = ['gemini-2.5-flash', 'gemini-3.1-flash-lite'];
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const REQUEST_TIMEOUT_MS = 30000;
const RETRYABLE_STATUS_CODES = new Set([429, 500, 502, 503, 504]);
const PERMANENT_STATUS_CODES = new Set([400, 401, 403, 404]);

function getApiKey(): string | null {
  const candidates = [
    process.env.GEMINI_API_KEY,
    process.env.GOOGLE_API_KEY,
    process.env.API_KEY,
  ];
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (trimmed && trimmed !== 'MY_GEMINI_API_KEY') {
      return trimmed;
    }
  }
  return null;
}

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = getApiKey();
  if (!apiKey) {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function estimateBase64Bytes(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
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

function safeParseModelJson<T>(rawText: string): T {
  let cleaned = rawText.trim();

  // Strip markdown code fences such as ```json ... ``` or ``` ... ```
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();

  // Extract content between the first '{' and the last '}'
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
    cleaned = cleaned.slice(firstBrace, lastBrace + 1);
  }

  return JSON.parse(cleaned) as T;
}

interface ExtractedErrorInfo {
  httpStatus: number;
  retryable: boolean;
  message: string;
  details: unknown;
}

function classifyError(err: unknown): ExtractedErrorInfo {
  const e = err as {
    status?: number;
    code?: number | string;
    message?: string;
    error?: { code?: number; message?: string; status?: string };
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

  // Detect embedded status codes inside SDK error message JSON if status wasn't top-level
  if (status === 500 && typeof message === 'string') {
    const match = message.match(/"code"\s*:\s*(\d{3})/);
    if (match) {
      status = Number(match[1]);
    }
  }

  if (err instanceof SyntaxError) {
    return {
      httpStatus: 422,
      retryable: false,
      message: `Invalid JSON returned by model: ${message}`,
      details: message,
    };
  }

  if (e?.isTimeout) {
    return {
      httpStatus: 504,
      retryable: true,
      message,
      details: message,
    };
  }

  if (PERMANENT_STATUS_CODES.has(status)) {
    return {
      httpStatus: status,
      retryable: false,
      message,
      details: e?.error ?? message,
    };
  }

  if (RETRYABLE_STATUS_CODES.has(status)) {
    return {
      httpStatus: status,
      retryable: true,
      message,
      details: e?.error ?? message,
    };
  }

  return {
    httpStatus: 500,
    retryable: true,
    message,
    details: e?.error ?? message,
  };
}

async function generateWithValidModel(
  ai: GoogleGenAI,
  params: Omit<Parameters<GoogleGenAI['models']['generateContent']>[0], 'model'>,
) {
  let lastError: unknown;

  for (let i = 0; i < MODEL_CANDIDATES.length; i++) {
    const model = MODEL_CANDIDATES[i];
    try {
      return await withTimeout(
        ai.models.generateContent({ ...params, model }),
        REQUEST_TIMEOUT_MS,
      );
    } catch (err) {
      lastError = err;
      const info = classifyError(err);
      console.error(`[Maths Helper] Model ${model} failed (${info.httpStatus}):`, info.message);
      // Try next Flash model candidate on 404 (model unavailable), 429 (per-model quota), or 503 (temporary overload)
      const canFallback =
        (info.httpStatus === 404 || info.httpStatus === 429 || info.httpStatus === 503) &&
        i < MODEL_CANDIDATES.length - 1;
      if (!canFallback) {
        throw err;
      }
    }
  }

  throw lastError;
}

async function startServer() {
  const app = express();

  app.use(express.json({ limit: '6mb' }));

  app.post('/api/extract-maths', async (req: Request, res: Response) => {
    try {
      const body = req.body as { imageBase64?: unknown; mimeType?: unknown };
      const imageBase64 = typeof body.imageBase64 === 'string' ? body.imageBase64.trim() : '';
      const mimeType = typeof body.mimeType === 'string' ? body.mimeType.trim() : '';

      if (!imageBase64 || !ALLOWED_MIME_TYPES.has(mimeType)) {
        res.status(400).json({
          ok: false,
          code: 'INVALID_IMAGE',
          retryable: false,
          debugMessage: 'Invalid or missing image file type',
        });
        return;
      }

      if (estimateBase64Bytes(imageBase64) > MAX_IMAGE_BYTES) {
        res.status(400).json({
          ok: false,
          code: 'IMAGE_TOO_LARGE',
          retryable: false,
          debugMessage: 'Image exceeds 4 MB limit',
        });
        return;
      }

      const ai = getGeminiClient();
      if (!ai) {
        console.error('[Maths Helper] Missing GEMINI_API_KEY in server environment');
        res.status(401).json({
          ok: false,
          code: 'MISSING_API_KEY',
          retryable: false,
          debugMessage: 'GEMINI_API_KEY is not configured on the server',
        });
        return;
      }

      const imagePart = {
        inlineData: {
          mimeType,
          data: imageBase64,
        },
      };

      const textPart = {
        text: 'Extract ONLY the maths problem text, numbers, equations, or word problem from this image. Ignore all backgrounds, doodles, page numbers, headers, decorations, and unrelated text. Write mathematical expressions in clean plain text so a user can easily read and edit them (e.g., 3/4, x^2, √16). If no maths problem is present in the image, set hasMathsProblem to false and extractedText to an empty string.',
      };

      const response = await generateWithValidModel(ai, {
        contents: { parts: [imagePart, textPart] },
        config: {
          systemInstruction:
            'You are a precise maths OCR extractor. Extract only the maths problem from the image in English and ignore everything else.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              hasMathsProblem: {
                type: Type.BOOLEAN,
                description:
                  'True if a maths problem or equation is present in the image, false otherwise.',
              },
              extractedText: {
                type: Type.STRING,
                description: 'Clean editable plain text of the maths problem only.',
              },
            },
            required: ['hasMathsProblem', 'extractedText'],
          },
        },
      });

      const rawText = (response.text ?? '').trim();
      const parsed = safeParseModelJson<{
        hasMathsProblem?: unknown;
        extractedText?: unknown;
      }>(rawText);

      if (typeof parsed.hasMathsProblem !== 'boolean') {
        console.error('[Maths Helper] Invalid extract schema response:', rawText);
        res.status(422).json({
          ok: false,
          code: 'INVALID_SCHEMA',
          retryable: false,
          debugMessage: 'Unexpected JSON shape from OCR model',
          debugResponse: rawText,
        });
        return;
      }

      res.json({
        ok: true,
        hasMathsProblem: parsed.hasMathsProblem,
        extractedText: typeof parsed.extractedText === 'string' ? parsed.extractedText.trim() : '',
      });
    } catch (err) {
      const info = classifyError(err);
      console.error('[Maths Helper] /api/extract-maths error:', info);
      res.status(info.httpStatus).json({
        ok: false,
        code: 'REQUEST_FAILED',
        retryable: info.retryable,
        debugMessage: info.message,
        debugDetails: info.details,
      });
    }
  });

  app.post('/api/solve-maths', async (req: Request, res: Response) => {
    try {
      const body = req.body as { problem?: unknown };
      const problem = typeof body.problem === 'string' ? body.problem.trim() : '';

      if (!problem) {
        res.status(400).json({
          ok: false,
          code: 'EMPTY_INPUT',
          retryable: false,
          debugMessage: 'Problem text is empty',
        });
        return;
      }

      if (problem.length > 4000) {
        res.status(400).json({
          ok: false,
          code: 'INPUT_TOO_LONG',
          retryable: false,
          debugMessage: 'Problem text exceeds 4000 characters',
        });
        return;
      }

      const ai = getGeminiClient();
      if (!ai) {
        console.error('[Maths Helper] Missing GEMINI_API_KEY in server environment');
        res.status(401).json({
          ok: false,
          code: 'MISSING_API_KEY',
          retryable: false,
          debugMessage: 'GEMINI_API_KEY is not configured on the server',
        });
        return;
      }

      const response = await generateWithValidModel(ai, {
        contents:
          `Solve this problem in clear, simple English:\n\n${problem}\n\n` +
          'Rules:\n' +
          '- Only solve daily/school-level maths problems (arithmetic, fractions, percentages, ratios, algebra, geometry, simple word problems, basic mean/median/mode, unit conversion). If it is not a maths problem, set isMathsProblem to false, question to the input, steps to [], and finalAnswer to "".\n' +
          '- Write "working" and "finalAnswer" in clean plain-text maths using standard symbols (such as √, ², ³, ±, ×, ÷, /, ^, π), with NO LaTeX backslashes or $ signs (for example: "x = (-b ± √(b² - 4ac)) / 2a" or "3/4 + 1/2 = 5/4").',
        config: {
          systemInstruction:
            'You are a friendly maths tutor. Solve only maths problems, step by step, with simple explanations. Return the result strictly as the requested JSON.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              isMathsProblem: {
                type: Type.BOOLEAN,
                description: 'True only if the input is a daily or school-level maths problem.',
              },
              question: {
                type: Type.STRING,
                description: 'Clean plain-text statement of the maths question being solved.',
              },
              steps: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    title: {
                      type: Type.STRING,
                      description: 'Short step title in plain English.',
                    },
                    explanation: {
                      type: Type.STRING,
                      description: 'Short, simple explanation for students in plain English.',
                    },
                    working: {
                      type: Type.STRING,
                      description:
                        'Clean plain-text maths working (e.g., "3/4 + 1/2 = 5/4"). No LaTeX backslashes or $ signs.',
                    },
                  },
                  required: ['title', 'explanation', 'working'],
                },
              },
              finalAnswer: {
                type: Type.STRING,
                description:
                  'Clear final answer in clean plain-text maths (e.g., "4" or "5/4"). No LaTeX backslashes or $ signs.',
              },
            },
            required: ['isMathsProblem', 'question', 'steps', 'finalAnswer'],
          },
        },
      });

      const rawText = (response.text ?? '').trim();
      const parsed = safeParseModelJson<{
        isMathsProblem?: unknown;
        question?: unknown;
        steps?: unknown;
        finalAnswer?: unknown;
      }>(rawText);

      if (typeof parsed.isMathsProblem !== 'boolean') {
        console.error('[Maths Helper] Invalid solve schema response:', rawText);
        res.status(422).json({
          ok: false,
          code: 'INVALID_SCHEMA',
          retryable: false,
          debugMessage: 'Unexpected JSON shape from solver model',
          debugResponse: rawText,
        });
        return;
      }

      if (!parsed.isMathsProblem) {
        res.json({
          ok: true,
          isMathsProblem: false,
          question: problem,
          steps: [],
          finalAnswer: '',
        });
        return;
      }

      if (!Array.isArray(parsed.steps) || parsed.steps.length === 0) {
        console.error('[Maths Helper] Missing steps in solve response:', rawText);
        res.status(422).json({
          ok: false,
          code: 'INVALID_SCHEMA',
          retryable: false,
          debugMessage: 'Model response missing steps array',
          debugResponse: rawText,
        });
        return;
      }

      const steps = parsed.steps.map((rawStep, index) => {
        const step = (rawStep ?? {}) as {
          title?: unknown;
          explanation?: unknown;
          working?: unknown;
        };
        return {
          title:
            typeof step.title === 'string' && step.title.trim()
              ? step.title.trim()
              : `Step ${index + 1}`,
          explanation: typeof step.explanation === 'string' ? step.explanation.trim() : '',
          working: typeof step.working === 'string' ? step.working.trim() : '',
        };
      });

      const finalAnswer =
        typeof parsed.finalAnswer === 'string' ? parsed.finalAnswer.trim() : '';

      if (!finalAnswer) {
        console.error('[Maths Helper] Missing finalAnswer in solve response:', rawText);
        res.status(422).json({
          ok: false,
          code: 'INVALID_SCHEMA',
          retryable: false,
          debugMessage: 'Model response missing finalAnswer',
          debugResponse: rawText,
        });
        return;
      }

      const question =
        typeof parsed.question === 'string' && parsed.question.trim()
          ? parsed.question.trim()
          : problem;

      res.json({
        ok: true,
        isMathsProblem: true,
        question,
        steps,
        finalAnswer,
      });
    } catch (err) {
      const info = classifyError(err);
      console.error('[Maths Helper] /api/solve-maths error:', info);
      res.status(info.httpStatus).json({
        ok: false,
        code: 'REQUEST_FAILED',
        retryable: info.retryable,
        debugMessage: info.message,
        debugDetails: info.details,
      });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('/{*splat}', (_req: Request, res: Response) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Maths Helper server running on port ${PORT}`);
  });
}

startServer();
