export type ExplanationLanguage = 'en' | 'ur';
export type VoiceLanguage = 'en' | 'hi';

export interface SolutionStep {
  title: string;
  explanation: string;
  working: string;
  spokenHindi?: string;
}

export interface VoiceNarrationCache {
  steps: string[];
  finalAnswer: string;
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
  detectedLanguage: ExplanationLanguage;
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
  finalAnswerSpokenHindi?: string;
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

const URDU_SCRIPT_REGEX = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/;
const ROMAN_URDU_HINT_REGEX =
  /\b(karo|karein|karen|nikalo|nikalein|nikalen|batao|batayein|bataye|hal|sawal|jawab|kaise|kitna|kitne|kitni|barabar|hisab|jama|taqseem|zarb|nafi|feesad|mein|hain|hoga|hogi|hogaya|samjhao|samjho|likho|kya|kyun|aur|ko|ka|ki|ke)\b/i;

export function detectQuestionLanguage(text: string): ExplanationLanguage {
  const trimmed = text.trim();
  if (!trimmed) return 'en';
  if (URDU_SCRIPT_REGEX.test(trimmed)) return 'ur';
  if (ROMAN_URDU_HINT_REGEX.test(trimmed)) return 'ur';
  return 'en';
}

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
              'Extract the maths text from this image in its original language (English, Urdu script, or Roman Urdu). ' +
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
    detectedLanguage?: unknown;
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
        '2. Set detectedLanguage to "ur" if the questions are written in Urdu script or Roman Urdu, otherwise "en".\n' +
        '3. Keep "methodSummary" to 1-2 short sentences (or "" if no worked examples).\n' +
        '4. Keep "methodGuide" concise (3-4 short lines listing the book step sequence, formulas, and notation, or "" if none).\n' +
        '5. Put worked examples in "examples" and unsolved exercise questions in "questions" with { number, text } preserving each question\'s original wording.',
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
            detectedLanguage: {
              type: 'STRING',
              description: '"ur" if the questions are in Urdu script or Roman Urdu, otherwise "en".',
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
            'detectedLanguage',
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

  const fallbackLang = detectQuestionLanguage(combinedText);
  const detectedLanguage: ExplanationLanguage =
    parsed.detectedLanguage === 'ur' || parsed.detectedLanguage === 'en'
      ? parsed.detectedLanguage
      : fallbackLang;

  if (!parsed.isMathsContent) {
    return {
      ok: true,
      isMathsContent: false,
      detectedLanguage,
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
    detectedLanguage,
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
        ? `WORKED EXAMPLES:\n${examples.map((ex, i) => `Example ${i + 1}:\n${ex}`).join('\n\n')}\n\n`
        : '') +
      'STRICT RULE: Follow the exact same method, step sequence, formulas, and notation as the worked examples above.\n\n'
    : 'Solve using the standard school method.\n\n';

  const parsed = await callGemini<{
    isMathsProblem?: unknown;
    detectedLanguage?: unknown;
    number?: unknown;
    methodUsed?: unknown;
    missingDiagramNote?: unknown;
    steps?: unknown;
    finalAnswer?: unknown;
    finalAnswerSpokenHindi?: unknown;
  }>(
    {
      systemInstruction:
        'You are a friendly maths tutor. Automatically match the written solution language to the question language (English question -> full solution in English; Urdu script or Roman Urdu question -> full solution in simple Urdu script while keeping every mathematical term, operation name, digit, variable and formula in English). Never translate maths terms into Urdu. Return strictly the requested JSON.',
      contents:
        `${methodReferenceBlock}` +
        `QUESTION (${questionNumber}): ${questionText}\n\n` +
        'Language & Output Rules:\n' +
        '1. Detect the question language automatically:\n' +
        '   - If the question is in English: set detectedLanguage to "en". Write the entire solution (methodUsed, steps[].title, steps[].explanation, finalAnswer) in English. Leave spokenHindi and finalAnswerSpokenHindi as "".\n' +
        '   - If the question is in Urdu script OR Roman Urdu: set detectedLanguage to "ur". Write methodUsed, steps[].title, steps[].explanation, and any prose in finalAnswer in simple, easy Urdu script (NOT Roman Urdu). Keep ALL mathematical terms in English letters (for example: divide, multiply, add, subtract, plus, minus, equals, fraction, numerator, denominator, LCM, HCF, percentage, ratio, equation, variable, simplify, square root, power, area, perimeter, angle, average, mean, median, mode, formula, answer). Example: "اب ہم 12 کو 4 سے divide کریں گے، تو answer 3 آئے گا۔". Numbers, variables, and equations stay in normal English digits and symbols (12, x, 3/4 + 1/2).\n' +
        '   - ALSO when detectedLanguage is "ur", fill steps[].spokenHindi and finalAnswerSpokenHindi: write the same explanation in simple spoken Hindi using Devanagari script, with maths terms written in Devanagari phonetics (e.g., डिवाइड, मल्टिप्लाई, फ्रैक्शन, इक्वेशन, आंसर) and numbers as digits (12, 3, 4).\n' +
        '2. Keep steps concise: maximum 6 steps, with 1 to 2 short sentences per explanation.\n' +
        '3. If not a maths problem, set isMathsProblem to false.\n' +
        '4. If a required diagram is missing from text, explain politely what is missing in missingDiagramNote instead of guessing.\n' +
        '5. Write "working" and "finalAnswer" in clean plain-text Unicode maths (√, ², ³, ±, ×, ÷, /, ^, π) with NO LaTeX backslashes or $ signs.',
      generationConfig: {
        responseMimeType: 'application/json',
        maxOutputTokens: 1800,
        responseSchema: {
          type: 'OBJECT',
          properties: {
            isMathsProblem: {
              type: 'BOOLEAN',
              description: 'True only if the question is a school-level maths problem.',
            },
            detectedLanguage: {
              type: 'STRING',
              description: '"ur" if the question is in Urdu script or Roman Urdu, otherwise "en".',
            },
            number: {
              type: 'STRING',
              description: 'The question number or label.',
            },
            methodUsed: {
              type: 'STRING',
              description: 'Short label naming the method in the detected language.',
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
                  spokenHindi: {
                    type: 'STRING',
                    description:
                      'For "ur" questions only: concise Devanagari spoken Hindi version of this step with maths terms in Devanagari phonetics and numbers as digits; otherwise "".',
                  },
                },
                required: ['title', 'explanation', 'working', 'spokenHindi'],
              },
            },
            finalAnswer: {
              type: 'STRING',
              description:
                'Clear final answer in clean plain-text Unicode maths with units if applicable.',
            },
            finalAnswerSpokenHindi: {
              type: 'STRING',
              description:
                'For "ur" questions only: short Devanagari spoken Hindi sentence stating the final answer; otherwise "".',
            },
          },
          required: [
            'isMathsProblem',
            'detectedLanguage',
            'number',
            'methodUsed',
            'missingDiagramNote',
            'steps',
            'finalAnswer',
            'finalAnswerSpokenHindi',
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

  const fallbackLanguage = detectQuestionLanguage(questionText);
  const language: ExplanationLanguage =
    parsed.detectedLanguage === 'ur' || parsed.detectedLanguage === 'en'
      ? parsed.detectedLanguage
      : fallbackLanguage;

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
      spokenHindi?: unknown;
    };
    const spokenHindi =
      typeof step.spokenHindi === 'string' && step.spokenHindi.trim()
        ? step.spokenHindi.trim()
        : undefined;
    return {
      title:
        typeof step.title === 'string' && step.title.trim()
          ? step.title.trim()
          : `Step ${index + 1}`,
      explanation: typeof step.explanation === 'string' ? step.explanation.trim() : '',
      working: typeof step.working === 'string' ? step.working.trim() : '',
      spokenHindi,
    };
  });

  const finalAnswer =
    typeof parsed.finalAnswer === 'string' ? parsed.finalAnswer.trim() : '';

  if (!finalAnswer) {
    console.error('[Maths Helper] Missing finalAnswer in solve-question response:', parsed);
    throw new FriendlyRequestError('FAILED');
  }

  const finalAnswerSpokenHindi =
    typeof parsed.finalAnswerSpokenHindi === 'string' &&
    parsed.finalAnswerSpokenHindi.trim()
      ? parsed.finalAnswerSpokenHindi.trim()
      : undefined;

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
    finalAnswerSpokenHindi,
    language,
  };
}

export async function generateVoiceNarration(
  solution: SolveQuestionResponse,
  targetVoiceLanguage: VoiceLanguage,
  signal?: AbortSignal,
): Promise<VoiceNarrationCache> {
  const stepsSummary = solution.steps
    .map(
      (s, i) =>
        `Step ${i + 1}: title="${s.title}", explanation="${s.explanation}", working="${s.working}"`,
    )
    .join('\n');

  const isHindiTarget = targetVoiceLanguage === 'hi';

  const prompt = isHindiTarget
    ? `Convert these maths solution steps into short, natural spoken Hindi in Devanagari script.\n` +
      `Rules:\n` +
      `- Write strictly in Devanagari Hindi (do not use Urdu or Latin letters for words).\n` +
      `- Write maths terms in Devanagari phonetics (for example: डिवाइड, मल्टिप्लाई, फ्रैक्शन, इक्वेशन, स्टेप, आंसर).\n` +
      `- Keep numbers as digits (12, 3, 4).\n` +
      `- Convert each step into 1-2 short spoken sentences matching the order of steps.\n` +
      `- Also write a short spoken finalAnswer sentence.\n\n` +
      `STEPS:\n${stepsSummary}\n\nFINAL ANSWER: ${solution.finalAnswer}`
    : `Convert these maths solution steps into short, clear spoken English narration.\n` +
      `Rules:\n` +
      `- Keep each step to 1-2 short natural sentences suitable for reading aloud.\n` +
      `- Keep numbers and maths terms natural for English speech.\n` +
      `- Also write a short spoken finalAnswer sentence.\n\n` +
      `STEPS:\n${stepsSummary}\n\nFINAL ANSWER: ${solution.finalAnswer}`;

  const parsed = await callGemini<{
    steps?: unknown;
    finalAnswer?: unknown;
  }>(
    {
      systemInstruction:
        'You convert maths solutions into brief, clear spoken narration. Return strictly the requested JSON.',
      contents: prompt,
      generationConfig: {
        responseMimeType: 'application/json',
        maxOutputTokens: 1500,
        responseSchema: {
          type: 'OBJECT',
          properties: {
            steps: {
              type: 'ARRAY',
              items: { type: 'STRING' },
              description: 'Spoken narration string for each step in order.',
            },
            finalAnswer: {
              type: 'STRING',
              description: 'Short spoken narration for the final answer.',
            },
          },
          required: ['steps', 'finalAnswer'],
        },
      },
    },
    signal,
  );

  const steps = Array.isArray(parsed.steps)
    ? parsed.steps.map((s) => (typeof s === 'string' ? s.trim() : ''))
    : [];

  const finalAnswer =
    typeof parsed.finalAnswer === 'string' ? parsed.finalAnswer.trim() : '';

  if (steps.length !== solution.steps.length || !finalAnswer) {
    throw new Error('Incomplete voice narration output');
  }

  return { steps, finalAnswer };
}
