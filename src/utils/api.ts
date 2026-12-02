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

export interface GeminiPayload {
  model: string;
  contents: unknown;
  systemInstruction?: string;
  generationConfig?: {
    responseMimeType?: string;
    responseSchema?: Record<string, unknown>;
  };
}

interface GeminiProxyResponse {
  ok?: boolean;
  text?: string;
  model?: string;
  error?: string;
  retryable?: boolean;
}

const GEMINI_MODEL = 'gemini-2.5-flash';
const RETRY_DELAYS_MS = [1000, 2000, 4000];
const REQUEST_TIMEOUT_MS = 30000;
const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);
const PERMANENT_HTTP_STATUSES = new Set([400, 401, 403, 404, 405, 413, 422]);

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
          // Do not retry invalid JSON schema issues
          throw new FriendlyRequestError('FAILED');
        }
      }

      console.error('[Maths Helper] /api/gemini error response:', {
        attempt: attempt + 1,
        status: response.status,
        error: proxyData?.error,
        rawBody,
      });

      if (response.status === 413) {
        throw new FriendlyRequestError('IMAGE_TOO_LARGE');
      }

      if (PERMANENT_HTTP_STATUSES.has(response.status) || proxyData?.retryable === false) {
        throw new FriendlyRequestError('FAILED');
      }

      const isTemporary =
        RETRYABLE_HTTP_STATUSES.has(response.status) || proxyData?.retryable === true;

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

      console.error('[Maths Helper] /api/gemini request exception:', {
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
      model: GEMINI_MODEL,
      systemInstruction:
        'You are a precise maths textbook OCR extractor. Return only the requested JSON.',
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
              'Extract the full mathematical text from this image in English. ' +
              'Keep all question numbering (e.g., 1, 2, Q1(a)), worked examples, rules, formulas, tables, and diagram labels written in text. ' +
              'Ignore page numbers, running headers, footers, ads, doodles, and decorative elements. ' +
              'Write mathematical symbols cleanly in plain text (such as √, ², ³, ±, ×, ÷, /, ^, π). ' +
              'If the image contains no maths content at all, set isMathsPage to false and extractedText to "".',
          },
        ],
      },
      generationConfig: {
        responseMimeType: 'application/json',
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
                'Full extracted maths text preserving numbering, formulas, examples, and labels.',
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
      model: GEMINI_MODEL,
      systemInstruction:
        'You are a friendly maths tutor analyzing textbook/worksheet pages. Separate worked examples and teaching methods from exercise questions. Return the result strictly as the requested JSON.',
      contents:
        `Analyze the following maths textbook/worksheet content:\n\n${combinedText.trim()}\n\n` +
        'Tasks:\n' +
        '1. Decide if this content is school-level maths (arithmetic, fractions, percentages, ratios, algebra, geometry, word problems, basic statistics, unit conversion). If it is NOT maths, set isMathsContent to false.\n' +
        '2. Separate any solved Worked Examples / rules / formulas from the unsolved Exercise Questions.\n' +
        '3. Build a clear "methodSummary" (short 1-3 sentence summary for the user of the method/rules found, or "" if no worked example or rule is present).\n' +
        '4. Build a detailed "methodGuide" describing the exact steps, formulas, notation, layout, wording style, and level of detail used in the worked examples (or "" if none present).\n' +
        '5. List each worked example verbatim/cleanly in "examples".\n' +
        '6. List each unsolved exercise question in "questions" with its "number" (e.g., "1", "2", "Q1(a)") and full "text" in plain Unicode maths.',
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            isMathsContent: {
              type: 'BOOLEAN',
              description: 'True if the content is school-level maths.',
            },
            methodSummary: {
              type: 'STRING',
              description:
                'Short summary of the method/rules learned from worked examples, or empty string if none.',
            },
            methodGuide: {
              type: 'STRING',
              description:
                'Detailed guide of the steps, formulas, notation, and style of the worked examples, or empty string if none.',
            },
            examples: {
              type: 'ARRAY',
              items: { type: 'STRING' },
              description: 'List of worked examples found on the page.',
            },
            questions: {
              type: 'ARRAY',
              items: {
                type: 'OBJECT',
                properties: {
                  number: {
                    type: 'STRING',
                    description: 'Question label/number such as "1", "2", or "Q1(a)".',
                  },
                  text: {
                    type: 'STRING',
                    description: 'Full plain-text statement of the question.',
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
  },
  signal?: AbortSignal,
): Promise<SolveQuestionResponse> {
  const questionNumber = params.questionNumber.trim() || '1';
  const questionText = params.questionText.trim();
  const methodGuide = params.methodGuide?.trim() ?? '';
  const examples = (params.examples ?? []).filter((e) => e.trim().length > 0);
  const hasBookMethod = Boolean(methodGuide || examples.length > 0);

  const methodReferenceBlock = hasBookMethod
    ? `BOOK METHOD GUIDE:\n${methodGuide || 'Follow the worked examples closely.'}\n\n` +
      (examples.length > 0
        ? `WORKED EXAMPLES FROM THE PAGE:\n${examples.map((ex, i) => `Example ${i + 1}:\n${ex}`).join('\n\n')}\n\n`
        : '') +
      'STRICT RULE: Solve the question using the EXACT same method, sequence of steps, formulas, notation, layout, and wording style shown in the worked examples above. Do not use a different or shortcut method.\n\n'
    : 'No worked example was provided. Solve using the standard, clear school-level method. State the method used (e.g., "Standard school method").\n\n';

  const parsed = await callGemini<{
    isMathsProblem?: unknown;
    number?: unknown;
    methodUsed?: unknown;
    missingDiagramNote?: unknown;
    steps?: unknown;
    finalAnswer?: unknown;
  }>(
    {
      model: GEMINI_MODEL,
      systemInstruction:
        'You are a friendly maths tutor. Solve only maths problems, step by step, with simple explanations. Return the result strictly as the requested JSON.',
      contents:
        `${methodReferenceBlock}` +
        `QUESTION TO SOLVE:\nNumber: ${questionNumber}\nText: ${questionText}\n\n` +
        'Instructions:\n' +
        '- Only solve school-level maths problems. If this is not a maths problem, set isMathsProblem to false.\n' +
        '- If the question requires a diagram/figure whose values or labels are missing from the text, do NOT guess—set missingDiagramNote to a polite note explaining exactly what diagram details are missing, leave steps empty, and set finalAnswer to "".\n' +
        '- Otherwise, set missingDiagramNote to "" and provide clear numbered steps matching the book method (e.g., formula first, then substitution, then simplification, then final answer with units).\n' +
        '- Write "working" and "finalAnswer" in clean plain-text Unicode maths (√, ², ³, ±, ×, ÷, /, ^, π) with NO LaTeX backslashes or $ signs.',
      generationConfig: {
        responseMimeType: 'application/json',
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
    };
  }

  if (!Array.isArray(parsed.steps) || parsed.steps.length === 0) {
    console.error('[Maths Helper] Missing steps in solve-question response:', parsed);
    throw new FriendlyRequestError('FAILED');
  }

  const steps: SolutionStep[] = parsed.steps.map((rawStep, index) => {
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
  };
}
