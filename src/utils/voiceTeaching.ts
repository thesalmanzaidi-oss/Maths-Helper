import type { ExplanationLanguage, SolveQuestionResponse } from './api';

export interface SpeechRun {
  text: string;
  lang: string;
  voice: SpeechSynthesisVoice | null;
  isUrdu: boolean;
}

export interface VoiceSegmentItem {
  label: string;
  text: string;
  stepIndex: number; // 0..steps.length-1 for steps, steps.length for finalAnswer
}

const URDU_CHAR_REGEX = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/;
const URDU_LETTER_REGEX = /[\u0620-\u065F\u066E-\u06D3\u06D5-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/;
const LATIN_OR_DIGIT_REGEX = /[A-Za-z0-9]/;

export function isSpeechSynthesisSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'speechSynthesis' in window &&
    typeof SpeechSynthesisUtterance !== 'undefined'
  );
}

export function containsUrduText(text: string): boolean {
  return URDU_CHAR_REGEX.test(text);
}

export function findUrduVoice(
  voices: SpeechSynthesisVoice[],
): SpeechSynthesisVoice | null {
  if (!voices.length) return null;

  const exactUrPk = voices.find((v) => v.lang.toLowerCase().replace('_', '-') === 'ur-pk');
  if (exactUrPk) return exactUrPk;

  const exactUrIn = voices.find((v) => v.lang.toLowerCase().replace('_', '-') === 'ur-in');
  if (exactUrIn) return exactUrIn;

  const anyUrLang = voices.find((v) => v.lang.toLowerCase().startsWith('ur'));
  if (anyUrLang) return anyUrLang;

  const namedUrdu = voices.find((v) => /urdu/i.test(v.name));
  return namedUrdu ?? null;
}

export function findEnglishVoice(
  voices: SpeechSynthesisVoice[],
): SpeechSynthesisVoice | null {
  if (!voices.length) return null;

  const englishVoices = voices.filter((v) => v.lang.toLowerCase().startsWith('en'));
  if (englishVoices.length > 0) {
    const defaultEn = englishVoices.find((v) => v.default);
    if (defaultEn) return defaultEn;

    const preferred =
      englishVoices.find((v) => /^en[-_]gb$/i.test(v.lang)) ??
      englishVoices.find((v) => /^en[-_]us$/i.test(v.lang)) ??
      englishVoices.find((v) => /^en[-_]in$/i.test(v.lang));
    return preferred ?? englishVoices[0];
  }

  return voices.find((v) => v.default) ?? voices[0] ?? null;
}

export function convertMathSymbolsToSpokenWords(input: string): string {
  if (!input) return '';

  let text = input
    .replace(/\$\$/g, ' ')
    .replace(/\$/g, ' ')
    .replace(/\r?\n+/g, '. ');

  // Exponents & roots
  text = text
    .replace(/√\s*\(([^)]+)\)/g, ' square root of $1 ')
    .replace(/√\s*([a-zA-Z0-9]+)/g, ' square root of $1 ')
    .replace(/√/g, ' square root of ')
    .replace(/²|\^2\b/g, ' squared ')
    .replace(/³|\^3\b/g, ' cubed ')
    .replace(/\^\s*\(([^)]+)\)/g, ' to the power of $1 ')
    .replace(/\^\s*([a-zA-Z0-9]+)/g, ' to the power of $1 ');

  // Operators & comparison symbols
  text = text
    .replace(/±/g, ' plus or minus ')
    .replace(/×|\*/g, ' times ')
    .replace(/÷/g, ' divided by ')
    .replace(/(\w|\))\s*\/\s*(\w|\()/g, '$1 divided by $2')
    .replace(/\//g, ' divided by ')
    .replace(/\+/g, ' plus ')
    .replace(/≠/g, ' is not equal to ')
    .replace(/≤/g, ' is less than or equal to ')
    .replace(/≥/g, ' is greater than or equal to ')
    .replace(/≈/g, ' is approximately equal to ')
    .replace(/=/g, ' equals ')
    .replace(/%/g, ' percent ')
    .replace(/π/g, ' pi ');

  // Minus sign: between operands, after whitespace before a digit/variable, or at start
  text = text
    .replace(/(^|[\s(=\[,،۔])-\s*(?=[a-zA-Z0-9(])/g, '$1minus ')
    .replace(/([a-zA-Z0-9)])\s+-\s+(?=[a-zA-Z0-9(])/g, '$1 minus ')
    .replace(/(\d)\s*-\s*(\d)/g, '$1 minus $2');

  return text.replace(/\s+/g, ' ').trim();
}

export function buildSolutionSpeechSegments(
  solution: SolveQuestionResponse,
): VoiceSegmentItem[] {
  const segments: VoiceSegmentItem[] = solution.steps.map((step, idx) => {
    const spokenTitle = convertMathSymbolsToSpokenWords(step.title);
    const spokenExplanation = convertMathSymbolsToSpokenWords(step.explanation);
    const spokenWorking = convertMathSymbolsToSpokenWords(step.working);

    const textParts = [
      `Step ${idx + 1}.`,
      spokenTitle,
      spokenExplanation,
      spokenWorking,
    ].filter((part) => part && part.trim().length > 0);

    return {
      label: `Step ${idx + 1} of ${solution.steps.length}`,
      text: textParts.join(' '),
      stepIndex: idx,
    };
  });

  if (solution.finalAnswer) {
    segments.push({
      label: 'Final Answer',
      text: `Final Answer: ${convertMathSymbolsToSpokenWords(solution.finalAnswer)}`,
      stepIndex: solution.steps.length,
    });
  }

  return segments;
}

export function splitIntoSpeechRuns(
  spokenText: string,
  language: ExplanationLanguage,
  urduVoice: SpeechSynthesisVoice | null,
  englishVoice: SpeechSynthesisVoice | null,
): SpeechRun[] {
  const cleaned = spokenText.trim();
  if (!cleaned) return [];

  const hasUrduChars = containsUrduText(cleaned);

  // English mode or no Urdu characters present: single continuous English run
  if (language !== 'ur' || !hasUrduChars) {
    return [
      {
        text: cleaned,
        lang: englishVoice?.lang || 'en-US',
        voice: englishVoice,
        isUrdu: false,
      },
    ];
  }

  // Urdu script exists, but no Urdu voice is installed on device: fallback to best available voice
  if (!urduVoice) {
    return [
      {
        text: cleaned,
        lang: englishVoice?.lang || 'en-US',
        voice: englishVoice,
        isUrdu: false,
      },
    ];
  }

  // Split mixed Urdu + English sentence into contiguous language runs
  const rawTokens =
    cleaned.match(
      /[\u0620-\u065F\u066E-\u06D3\u06D5-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF\u200C\u200D]+|[A-Za-z0-9][A-Za-z0-9.,:;'%-]*|\s+|[^\s]/g,
    ) ?? [cleaned];

  const runs: SpeechRun[] = [];

  for (const token of rawTokens) {
    if (!token) continue;

    if (/^\s+$/.test(token)) {
      if (runs.length > 0) {
        runs[runs.length - 1].text += ' ';
      }
      continue;
    }

    const tokenIsUrdu = URDU_LETTER_REGEX.test(token);
    const tokenIsLatin = LATIN_OR_DIGIT_REGEX.test(token);

    if (!tokenIsUrdu && !tokenIsLatin) {
      // Neutral punctuation attaches to current run so no silent/empty runs exist
      if (runs.length > 0) {
        runs[runs.length - 1].text += token;
      }
      continue;
    }

    const targetIsUrdu = tokenIsUrdu;
    const last = runs[runs.length - 1];

    if (last && last.isUrdu === targetIsUrdu) {
      last.text += token;
    } else {
      runs.push({
        text: token,
        lang: targetIsUrdu ? urduVoice.lang || 'ur-PK' : englishVoice?.lang || 'en-US',
        voice: targetIsUrdu ? urduVoice : englishVoice,
        isUrdu: targetIsUrdu,
      });
    }
  }

  return runs
    .map((r) => ({ ...r, text: r.text.trim() }))
    .filter((r) => r.text.length > 0);
}
