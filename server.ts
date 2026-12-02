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
const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
]);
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
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();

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

  // Step 1: Extract full maths text from a single image (keeping numbering, formulas, tables, labels)
  app.post('/api/extract-page-text', async (req: Request, res: Response) => {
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
        text:
          'Extract the full mathematical text from this image in English. ' +
          'Keep all question numbering (e.g., 1, 2, Q1(a)), worked examples, rules, formulas, tables, and diagram labels written in text. ' +
          'Ignore page numbers, running headers, footers, ads, doodles, and decorative elements. ' +
          'Write mathematical symbols cleanly in plain text (such as √, ², ³, ±, ×, ÷, /, ^, π). ' +
          'If the image contains no maths content at all, set isMathsPage to false and extractedText to "".',
      };

      const response = await generateWithValidModel(ai, {
        contents: { parts: [imagePart, textPart] },
        config: {
          systemInstruction:
            'You are a precise maths textbook OCR extractor. Return only the requested JSON.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              isMathsPage: {
                type: Type.BOOLEAN,
                description: 'True if any maths problems, examples, formulas, or exercises are visible.',
              },
              extractedText: {
                type: Type.STRING,
                description: 'Full extracted maths text preserving numbering, formulas, examples, and labels.',
              },
            },
            required: ['isMathsPage', 'extractedText'],
          },
        },
      });

      const rawText = (response.text ?? '').trim();
      const parsed = safeParseModelJson<{
        isMathsPage?: unknown;
        extractedText?: unknown;
      }>(rawText);

      if (typeof parsed.isMathsPage !== 'boolean') {
        console.error('[Maths Helper] Invalid OCR schema response:', rawText);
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
        isMathsPage: parsed.isMathsPage,
        extractedText: typeof parsed.extractedText === 'string' ? parsed.extractedText.trim() : '',
      });
    } catch (err) {
      const info = classifyError(err);
      console.error('[Maths Helper] /api/extract-page-text error:', info);
      res.status(info.httpStatus).json({
        ok: false,
        code: 'REQUEST_FAILED',
        retryable: info.retryable,
        debugMessage: info.message,
        debugDetails: info.details,
      });
    }
  });

  // Step 2: Analyze extracted text into Worked Examples / Method Guide and Exercise Questions
  app.post('/api/analyze-page', async (req: Request, res: Response) => {
    try {
      const body = req.body as { combinedText?: unknown };
      const combinedText = typeof body.combinedText === 'string' ? body.combinedText.trim() : '';

      if (!combinedText) {
        res.status(400).json({
          ok: false,
          code: 'EMPTY_INPUT',
          retryable: false,
          debugMessage: 'Combined text is empty',
        });
        return;
      }

      if (combinedText.length > 24000) {
        res.status(400).json({
          ok: false,
          code: 'INPUT_TOO_LONG',
          retryable: false,
          debugMessage: 'Input text is too long',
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
          `Analyze the following maths textbook/worksheet content:\n\n${combinedText}\n\n` +
          'Tasks:\n' +
          '1. Decide if this content is school-level maths (arithmetic, fractions, percentages, ratios, algebra, geometry, word problems, basic statistics, unit conversion). If it is NOT maths, set isMathsContent to false.\n' +
          '2. Separate any solved Worked Examples / rules / formulas from the unsolved Exercise Questions.\n' +
          '3. Build a clear "methodSummary" (short 1-3 sentence summary for the user of the method/rules found, or "" if no worked example or rule is present).\n' +
          '4. Build a detailed "methodGuide" describing the exact steps, formulas, notation, layout, wording style, and level of detail used in the worked examples (or "" if none present).\n' +
          '5. List each worked example verbatim/cleanly in "examples".\n' +
          '6. List each unsolved exercise question in "questions" with its "number" (e.g., "1", "2", "Q1(a)") and full "text" in plain Unicode maths.',
        config: {
          systemInstruction:
            'You are a friendly maths tutor analyzing textbook/worksheet pages. Separate worked examples and teaching methods from exercise questions. Return the result strictly as the requested JSON.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              isMathsContent: {
                type: Type.BOOLEAN,
                description: 'True if the content is school-level maths.',
              },
              methodSummary: {
                type: Type.STRING,
                description: 'Short summary of the method/rules learned from worked examples, or empty string if none.',
              },
              methodGuide: {
                type: Type.STRING,
                description: 'Detailed guide of the steps, formulas, notation, and style of the worked examples, or empty string if none.',
              },
              examples: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: 'List of worked examples found on the page.',
              },
              questions: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    number: {
                      type: Type.STRING,
                      description: 'Question label/number such as "1", "2", or "Q1(a)".',
                    },
                    text: {
                      type: Type.STRING,
                      description: 'Full plain-text statement of the question.',
                    },
                  },
                  required: ['number', 'text'],
                },
              },
            },
            required: ['isMathsContent', 'methodSummary', 'methodGuide', 'examples', 'questions'],
          },
        },
      });

      const rawText = (response.text ?? '').trim();
      const parsed = safeParseModelJson<{
        isMathsContent?: unknown;
        methodSummary?: unknown;
        methodGuide?: unknown;
        examples?: unknown;
        questions?: unknown;
      }>(rawText);

      if (typeof parsed.isMathsContent !== 'boolean') {
        console.error('[Maths Helper] Invalid analyze-page schema response:', rawText);
        res.status(422).json({
          ok: false,
          code: 'INVALID_SCHEMA',
          retryable: false,
          debugMessage: 'Unexpected JSON shape from page analyzer',
          debugResponse: rawText,
        });
        return;
      }

      if (!parsed.isMathsContent) {
        res.json({
          ok: true,
          isMathsContent: false,
          methodSummary: '',
          methodGuide: '',
          examples: [],
          questions: [],
        });
        return;
      }

      const examples = Array.isArray(parsed.examples)
        ? parsed.examples.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        : [];

      const questions = Array.isArray(parsed.questions)
        ? parsed.questions
            .map((q, idx) => {
              const obj = (q ?? {}) as { number?: unknown; text?: unknown };
              const text = typeof obj.text === 'string' ? obj.text.trim() : '';
              if (!text) return null;
              const number =
                typeof obj.number === 'string' && obj.number.trim()
                  ? obj.number.trim()
                  : String(idx + 1);
              return { number, text };
            })
            .filter((q): q is { number: string; text: string } => q !== null)
        : [];

      res.json({
        ok: true,
        isMathsContent: true,
        methodSummary: typeof parsed.methodSummary === 'string' ? parsed.methodSummary.trim() : '',
        methodGuide: typeof parsed.methodGuide === 'string' ? parsed.methodGuide.trim() : '',
        examples,
        questions,
      });
    } catch (err) {
      const info = classifyError(err);
      console.error('[Maths Helper] /api/analyze-page error:', info);
      res.status(info.httpStatus).json({
        ok: false,
        code: 'REQUEST_FAILED',
        retryable: info.retryable,
        debugMessage: info.message,
        debugDetails: info.details,
      });
    }
  });

  // Step 3: Solve a single question following the learned Method Guide and Worked Examples
  app.post('/api/solve-question', async (req: Request, res: Response) => {
    try {
      const body = req.body as {
        questionNumber?: unknown;
        questionText?: unknown;
        methodGuide?: unknown;
        examples?: unknown;
      };

      const questionNumber =
        typeof body.questionNumber === 'string' && body.questionNumber.trim()
          ? body.questionNumber.trim()
          : '1';
      const questionText =
        typeof body.questionText === 'string' ? body.questionText.trim() : '';
      const methodGuide =
        typeof body.methodGuide === 'string' ? body.methodGuide.trim() : '';
      const examples = Array.isArray(body.examples)
        ? body.examples.filter((e): e is string => typeof e === 'string' && e.trim().length > 0)
        : [];

      if (!questionText) {
        res.status(400).json({
          ok: false,
          code: 'EMPTY_INPUT',
          retryable: false,
          debugMessage: 'Question text is empty',
        });
        return;
      }

      if (questionText.length > 4000) {
        res.status(400).json({
          ok: false,
          code: 'INPUT_TOO_LONG',
          retryable: false,
          debugMessage: 'Question text exceeds 4000 characters',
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

      const hasBookMethod = Boolean(methodGuide || examples.length > 0);

      const methodReferenceBlock = hasBookMethod
        ? `BOOK METHOD GUIDE:\n${methodGuide || 'Follow the worked examples closely.'}\n\n` +
          (examples.length > 0
            ? `WORKED EXAMPLES FROM THE PAGE:\n${examples.map((ex, i) => `Example ${i + 1}:\n${ex}`).join('\n\n')}\n\n`
            : '') +
          'STRICT RULE: Solve the question using the EXACT same method, sequence of steps, formulas, notation, layout, and wording style shown in the worked examples above. Do not use a different or shortcut method.\n\n'
        : 'No worked example was provided. Solve using the standard, clear school-level method. State the method used (e.g., "Standard school method").\n\n';

      const response = await generateWithValidModel(ai, {
        contents:
          `${methodReferenceBlock}` +
          `QUESTION TO SOLVE:\nNumber: ${questionNumber}\nText: ${questionText}\n\n` +
          'Instructions:\n' +
          '- Only solve school-level maths problems. If this is not a maths problem, set isMathsProblem to false.\n' +
          '- If the question requires a diagram/figure whose values or labels are missing from the text, do NOT guess—set missingDiagramNote to a polite note explaining exactly what diagram details are missing, leave steps empty, and set finalAnswer to "".\n' +
          '- Otherwise, set missingDiagramNote to "" and provide clear numbered steps matching the book method (e.g., formula first, then substitution, then simplification, then final answer with units).\n' +
          '- Write "working" and "finalAnswer" in clean plain-text Unicode maths (√, ², ³, ±, ×, ÷, /, ^, π) with NO LaTeX backslashes or $ signs.',
        config: {
          systemInstruction:
            'You are a friendly maths tutor. Solve only maths problems, step by step, with simple explanations. Return the result strictly as the requested JSON.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              isMathsProblem: {
                type: Type.BOOLEAN,
                description: 'True only if the question is a school-level maths problem.',
              },
              number: {
                type: Type.STRING,
                description: 'The question number or label.',
              },
              methodUsed: {
                type: Type.STRING,
                description: 'Short label naming which example or rule this solution follows.',
              },
              missingDiagramNote: {
                type: Type.STRING,
                description: 'Polite message explaining missing diagram details if unsolvable without a diagram, otherwise empty string.',
              },
              steps: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    title: { type: Type.STRING },
                    explanation: { type: Type.STRING },
                    working: { type: Type.STRING },
                  },
                  required: ['title', 'explanation', 'working'],
                },
              },
              finalAnswer: {
                type: Type.STRING,
                description: 'Clear final answer in clean plain-text Unicode maths with units if applicable.',
              },
            },
            required: ['isMathsProblem', 'number', 'methodUsed', 'missingDiagramNote', 'steps', 'finalAnswer'],
          },
        },
      });

      const rawText = (response.text ?? '').trim();
      const parsed = safeParseModelJson<{
        isMathsProblem?: unknown;
        number?: unknown;
        methodUsed?: unknown;
        missingDiagramNote?: unknown;
        steps?: unknown;
        finalAnswer?: unknown;
      }>(rawText);

      if (typeof parsed.isMathsProblem !== 'boolean') {
        console.error('[Maths Helper] Invalid solve-question schema response:', rawText);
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
          number: questionNumber,
          methodUsed: '',
          missingDiagramNote: '',
          steps: [],
          finalAnswer: '',
        });
        return;
      }

      const missingDiagramNote =
        typeof parsed.missingDiagramNote === 'string' ? parsed.missingDiagramNote.trim() : '';

      if (missingDiagramNote) {
        res.json({
          ok: true,
          isMathsProblem: true,
          number: typeof parsed.number === 'string' && parsed.number.trim() ? parsed.number.trim() : questionNumber,
          methodUsed:
            typeof parsed.methodUsed === 'string' && parsed.methodUsed.trim()
              ? parsed.methodUsed.trim()
              : hasBookMethod
                ? 'Book example method'
                : 'Standard school method',
          missingDiagramNote,
          steps: [],
          finalAnswer: '',
        });
        return;
      }

      if (!Array.isArray(parsed.steps) || parsed.steps.length === 0) {
        console.error('[Maths Helper] Missing steps in solve-question response:', rawText);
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
        console.error('[Maths Helper] Missing finalAnswer in solve-question response:', rawText);
        res.status(422).json({
          ok: false,
          code: 'INVALID_SCHEMA',
          retryable: false,
          debugMessage: 'Model response missing finalAnswer',
          debugResponse: rawText,
        });
        return;
      }

      res.json({
        ok: true,
        isMathsProblem: true,
        number:
          typeof parsed.number === 'string' && parsed.number.trim()
            ? parsed.number.trim()
            : questionNumber,
        methodUsed:
          typeof parsed.methodUsed === 'string' && parsed.methodUsed.trim()
            ? parsed.methodUsed.trim()
            : hasBookMethod
              ? 'Book example method'
              : 'Standard school method',
        missingDiagramNote: '',
        steps,
        finalAnswer,
      });
    } catch (err) {
      const info = classifyError(err);
      console.error('[Maths Helper] /api/solve-question error:', info);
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
