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

export type ExplanationLanguage = 'en' | 'ur';

export interface SolveQuestionResponse {
  ok: true;
  isMathsProblem: boolean;
  number: string;
  methodUsed: string;
  missingDiagramNote: string;
  steps: SolutionStep[];
  finalAnswer: string;
  language: ExplanationLanguage;
}

export class FriendlyRequestError extends Error {
  public readonly kind: 'OFFLINE' | 'FAILED' | 'INVALID_IMAGE' | 'IMAGE_TOO_LARGE';

  constructor(kind: 'OFFLINE' | 'FAILED' | 'INVALID_IMAGE' | 'IMAGE_TOO_LARGE') {
    super(kind);
    this.kind = kind;
  }
}

export interface GeminiPayload {
  model?: string;
  contents: unknown;
  systemInstruction?: string;
  generationConfig?: {
    responseMimeType?: string;
    responseSchema?: Record<string, unknown>;
    maxOutputTokens?: number;
    thinkingConfig?: {
      thinkingLevel?: string;
    };
  };
}

interface GeminiProxyResponse {
  ok?: boolean;
  text?: string;
  model?: string;
  error?: string;
  retryable?: boolean;
}

const RETRY_DELAYS_MS = [1000, 2000];
const REQUEST_TIMEOUT_MS = 55000;
const RETRYABLE_HTTP_STATUSES = new Set([429, 503]);
const PERMANENT_HTTP_STATUSES = new Set([400, 401, 403, 404, 405, 413, 422, 500]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

export async function callGemini<T>(
  payload: GeminiPayload,
  signal?: AbortSignal,
): Promise<T> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    console.error('[Maths Helper] Request blocked: browser is offline');
    throw new FriendlyRequestError('OFFLINE');
  }

  let retryIndex = 0;
  let timeoutRetryCount = 0;

  while (true) {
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
      const response = await fetch('/api/gemini', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: timeoutController.signal,
      });

      clearTimeout(timeoutId);
      signal?.removeEventListener('abort', onOuterAbort);

      const rawBody = await response.text();
      let proxyData: GeminiProxyResponse | null = null;
      try {
        proxyData = JSON.parse(rawBody) as GeminiProxyResponse;
      } catch {
        proxyData = null;
      }

      if (response.ok && proxyData && proxyData.ok && typeof proxyData.text === 'string') {
        try {
          return safeParseModelJson<T>(proxyData.text);
        } catch (parseErr) {
          console.error('[Maths Helper] Invalid JSON returned from Gemini:', {
            error: parseErr instanceof Error ? parseErr.message : String(parseErr),
            rawText: proxyData.text,
          });
          throw new FriendlyRequestError('FAILED');
        }
      }

      console.error('[Maths Helper] /api/gemini error response:', {
        attempt: retryIndex + 1,
        status: response.status,
        error: proxyData?.error,
        rawBody,
      });

      if (response.status === 413) {
        throw new FriendlyRequestError('IMAGE_TOO_LARGE');
      }

      if (response.status === 504) {
        if (timeoutRetryCount < 1) {
          timeoutRetryCount++;
          await sleep(1000);
          continue;
        }
        throw new FriendlyRequestError('FAILED');
      }

      if (PERMANENT_HTTP_STATUSES.has(response.status) || proxyData?.retryable === false) {
        throw new FriendlyRequestError('FAILED');
      }

      if (RETRYABLE_HTTP_STATUSES.has(response.status) && retryIndex < RETRY_DELAYS_MS.length) {
        const delay = RETRY_DELAYS_MS[retryIndex];
        retryIndex++;
        await sleep(delay);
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

      console.error('[Maths Helper] /api/gemini request exception:', {
        attempt: retryIndex + 1,
        timedOut,
        error: err instanceof Error ? err.message : String(err),
      });

      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        throw new FriendlyRequestError('OFFLINE');
      }

      if (timedOut) {
        if (timeoutRetryCount < 1) {
          timeoutRetryCount++;
          await sleep(1000);
          continue;
        }
        throw new FriendlyRequestError('FAILED');
      }

      if (retryIndex < RETRY_DELAYS_MS.length) {
        const delay = RETRY_DELAYS_MS[retryIndex];
        retryIndex++;
        await sleep(delay);
        continue;
      }

      throw new FriendlyRequestError('FAILED');
    }
  }
}

export async function extractPageText(
  imageBase64: string,
  mimeType: string,
  signal?: AbortSignal,
): Promise<ExtractPageTextResponse> {
  const parsed = await callGemini<{
    isMathsPage?: unknown;
    extractedText?: unknown;
  }>(
    {
      systemInstruction:
        'You are a fast, precise maths textbook OCR extractor. Return only the requested JSON.',
      contents: {
        parts: [
          {
            inlineData: {
              mimeType,
              data: imageBase64,
            },
          },
          {
            text:
              'Extract the maths text from this image in English. ' +
              'Keep question numbering (e.g., 1, 2, Q1(a)), worked examples, formulas, tables, and diagram labels. ' +
              'Ignore page numbers, headers, footers, ads, and doodles. ' +
              'Use clean plain-text Unicode maths (√, ², ³, ±, ×, ÷, /, ^, π). ' +
              'If no maths content is found, set isMathsPage to false and extractedText to "".',
          },
        ],
      },
      generationConfig: {
        responseMimeType: 'application/json',
        maxOutputTokens: 1500,
        responseSchema: {
          type: 'OBJECT',
          properties: {
            isMathsPage: {
              type: 'BOOLEAN',
              description:
                'True if any maths problems, examples, formulas, or exercises are visible.',
            },
            extractedText: {
              type: 'STRING',
              description:
                'Extracted maths text preserving numbering, formulas, examples, and labels.',
            },
          },
          required: ['isMathsPage', 'extractedText'],
        },
      },
    },
    signal,
  );

  if (typeof parsed.isMathsPage !== 'boolean') {
    console.error('[Maths Helper] Unexpected OCR schema shape:', parsed);
    throw new FriendlyRequestError('FAILED');
  }

  return {
    ok: true,
    isMathsPage: parsed.isMathsPage,
    extractedText:
      typeof parsed.extractedText === 'string' ? parsed.extractedText.trim() : '',
  };
}

export async function analyzePageContent(
  combinedText: string,
  signal?: AbortSignal,
): Promise<AnalyzePageResponse> {
  const parsed = await callGemini<{
    isMathsContent?: unknown;
    methodSummary?: unknown;
    methodGuide?: unknown;
    examples?: unknown;
    questions?: unknown;
  }>(
    {
      systemInstruction:
        'You are a friendly maths tutor. Briefly separate worked examples and a short Method Guide from the exercise questions. Return strictly JSON.',
      contents:
        `Analyze this maths content concisely:\n\n${combinedText.trim()}\n\n` +
        '1. Set isMathsContent to false if this is NOT school-level maths.\n' +
        '2. Keep "methodSummary" to 1-2 short sentences (or "" if no worked examples).\n' +
        '3. Keep "methodGuide" concise (3-4 short lines listing the book step sequence, formulas, and notation, or "" if none).\n' +
        '4. Put worked examples in "examples" and unsolved exercise questions in "questions" with { number, text }.',
      generationConfig: {
        responseMimeType: 'application/json',
        maxOutputTokens: 1500,
        responseSchema: {
          type: 'OBJECT',
          properties: {
            isMathsContent: {
              type: 'BOOLEAN',
              description: 'True if the content is school-level maths.',
            },
            methodSummary: {
              type: 'STRING',
              description: '1-2 sentence summary of the method/rules, or empty string if none.',
            },
            methodGuide: {
              type: 'STRING',
              description: 'Concise guide of steps, formulas, and notation, or empty string if none.',
            },
            examples: {
              type: 'ARRAY',
              items: { type: 'STRING' },
              description: 'Worked examples found on the page.',
            },
            questions: {
              type: 'ARRAY',
              items: {
                type: 'OBJECT',
                properties: {
                  number: {
                    type: 'STRING',
                    description: 'Question label such as "1", "2", or "Q1(a)".',
                  },
                  text: {
                    type: 'STRING',
                    description: 'Plain-text statement of the question.',
                  },
                },
                required: ['number', 'text'],
              },
            },
          },
          required: [
            'isMathsContent',
            'methodSummary',
            'methodGuide',
            'examples',
            'questions',
          ],
        },
      },
    },
    signal,
  );

  if (typeof parsed.isMathsContent !== 'boolean') {
    console.error('[Maths Helper] Unexpected analyze-page schema shape:', parsed);
    throw new FriendlyRequestError('FAILED');
  }

  if (!parsed.isMathsContent) {
    return {
      ok: true,
      isMathsContent: false,
      methodSummary: '',
      methodGuide: '',
      examples: [],
      questions: [],
    };
  }

  const examples = Array.isArray(parsed.examples)
    ? parsed.examples.filter(
        (item): item is string => typeof item === 'string' && item.trim().length > 0,
      )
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
        .filter((q): q is AnalyzedQuestion => q !== null)
    : [];

  return {
    ok: true,
    isMathsContent: true,
    methodSummary:
      typeof parsed.methodSummary === 'string' ? parsed.methodSummary.trim() : '',
    methodGuide:
      typeof parsed.methodGuide === 'string' ? parsed.methodGuide.trim() : '',
    examples,
    questions,
  };
}

export async function solveExerciseQuestion(
  params: {
    questionNumber: string;
    questionText: string;
    methodGuide?: string;
    examples?: string[];
    language?: ExplanationLanguage;
  },
  signal?: AbortSignal,
): Promise<SolveQuestionResponse> {
  const questionNumber = params.questionNumber.trim() || '1';
  const questionText = params.questionText.trim();
  const methodGuide = params.methodGuide?.trim() ?? '';
  const examples = (params.examples ?? []).filter((e) => e.trim().length > 0);
  const hasBookMethod = Boolean(methodGuide || examples.length > 0);
  const language: ExplanationLanguage = params.language === 'ur' ? 'ur' : 'en';

  const methodReferenceBlock = hasBookMethod
    ? `BOOK METHOD GUIDE:\n${methodGuide || 'Follow the worked examples closely.'}\n\n` +
      (examples.length > 0
        ? `WORKED EXAMPLES:\n${examples.map((ex, i) => `Example ${i + 1}:\n${ex}`).join('\n\n')}\n\n`
        : '') +
      'STRICT RULE: Follow the exact same method, step sequence, formulas, and notation as the worked examples above.\n\n'
    : 'Solve using the standard school method. Set methodUsed to "Standard school method".\n\n';

  const urduInstruction =
    language === 'ur'
      ? ' When the language is Urdu, write explanations in simple, easy Urdu script, but keep every mathematical term, operation name and formula in English. Do not translate maths terms into Urdu.'
      : '';

  const urduPromptRules =
    language === 'ur'
      ? '- LANGUAGE MODE = URDU:\n' +
        '  * Write ONLY "title" and "explanation" inside each step in simple, easy Urdu script (NOT Roman Urdu).\n' +
        '  * Keep ALL mathematical terms, operation names, variables, digits, and formulas in English letters/digits. NEVER translate maths words into Urdu.\n' +
        '  * Examples of terms that MUST stay in English: "divide" (not "تقسیم"), "multiply" (not "ضرب"), "add", "subtract", "plus", "minus", "equals", "fraction", "numerator", "denominator", "LCM", "HCF", "percentage", "ratio", "equation", "variable", "simplify", "square root", "power", "area", "perimeter", "angle", "average", "mean", "median", "mode", "formula", "answer".\n' +
        '  * Example style: "اب ہم 12 کو 4 سے divide کریں گے، تو answer 3 آئے گا۔"\n' +
        '  * Keep numbers, variables, and equations in normal English digits and symbols (12, x, 3/4 + 1/2).\n' +
        '  * Keep "methodUsed", "working", and "finalAnswer" in English / clean plain-text Unicode maths.\n'
      : '';

  const parsed = await callGemini<{
    isMathsProblem?: unknown;
    number?: unknown;
    methodUsed?: unknown;
    missingDiagramNote?: unknown;
    steps?: unknown;
    finalAnswer?: unknown;
  }>(
    {
      systemInstruction:
        'You are a friendly maths tutor. Solve only maths problems with concise, clear steps. Return strictly the requested JSON.' +
        urduInstruction,
      contents:
        `${methodReferenceBlock}` +
        `QUESTION (${questionNumber}): ${questionText}\n\n` +
        'Rules:\n' +
        urduPromptRules +
        '- Keep steps concise: maximum 6 steps, with 1 to 2 short sentences per explanation.\n' +
        '- If not a maths problem, set isMathsProblem to false.\n' +
        '- If a required diagram is missing from text, explain politely what is missing in missingDiagramNote instead of guessing.\n' +
        '- Write "working" and "finalAnswer" in clean plain-text Unicode maths (√, ², ³, ±, ×, ÷, /, ^, π) with NO LaTeX backslashes or $ signs.',
      generationConfig: {
        responseMimeType: 'application/json',
        maxOutputTokens: 1500,
        responseSchema: {
          type: 'OBJECT',
          properties: {
            isMathsProblem: {
              type: 'BOOLEAN',
              description: 'True only if the question is a school-level maths problem.',
            },
            number: {
              type: 'STRING',
              description: 'The question number or label.',
            },
            methodUsed: {
              type: 'STRING',
              description: 'Short label naming which example or rule this solution follows.',
            },
            missingDiagramNote: {
              type: 'STRING',
              description:
                'Polite message explaining missing diagram details if unsolvable without a diagram, otherwise empty string.',
            },
            steps: {
              type: 'ARRAY',
              items: {
                type: 'OBJECT',
                properties: {
                  title: { type: 'STRING' },
                  explanation: { type: 'STRING' },
                  working: { type: 'STRING' },
                },
                required: ['title', 'explanation', 'working'],
              },
            },
            finalAnswer: {
              type: 'STRING',
              description:
                'Clear final answer in clean plain-text Unicode maths with units if applicable.',
            },
          },
          required: [
            'isMathsProblem',
            'number',
            'methodUsed',
            'missingDiagramNote',
            'steps',
            'finalAnswer',
          ],
        },
      },
    },
    signal,
  );

  if (typeof parsed.isMathsProblem !== 'boolean') {
    console.error('[Maths Helper] Unexpected solve-question schema shape:', parsed);
    throw new FriendlyRequestError('FAILED');
  }

  if (!parsed.isMathsProblem) {
    return {
      ok: true,
      isMathsProblem: false,
      number: questionNumber,
      methodUsed: '',
      missingDiagramNote: '',
      steps: [],
      finalAnswer: '',
      language,
    };
  }

  const missingDiagramNote =
    typeof parsed.missingDiagramNote === 'string' ? parsed.missingDiagramNote.trim() : '';

  if (missingDiagramNote) {
    return {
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
      missingDiagramNote,
      steps: [],
      finalAnswer: '',
      language,
    };
  }

  if (!Array.isArray(parsed.steps) || parsed.steps.length === 0) {
    console.error('[Maths Helper] Missing steps in solve-question response:', parsed);
    throw new FriendlyRequestError('FAILED');
  }

  const steps: SolutionStep[] = parsed.steps.slice(0, 6).map((rawStep, index) => {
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
    console.error('[Maths Helper] Missing finalAnswer in solve-question response:', parsed);
    throw new FriendlyRequestError('FAILED');
  }

  return {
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
    language,
  };
}
