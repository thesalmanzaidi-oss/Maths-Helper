import type {
  SolveQuestionResponse,
  VoiceLanguage,
  VoiceNarrationCache,
} from './api';

export interface VoiceSegmentItem {
  label: string;
  sentences: string[];
  stepIndex: number; // 0..steps.length-1 for steps, steps.length for finalAnswer
}

const URDU_CHAR_REGEX = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/;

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

export function getEnglishVoices(voices: SpeechSynthesisVoice[]): SpeechSynthesisVoice[] {
  const priority = (v: SpeechSynthesisVoice): number => {
    const lang = v.lang.toLowerCase().replace('_', '-');
    if (lang === 'en-us') return 0;
    if (lang === 'en-gb') return 1;
    if (lang === 'en-in') return 2;
    if (lang.startsWith('en')) return 3;
    return 9;
  };

  return voices
    .filter((v) => v.lang.toLowerCase().startsWith('en'))
    .sort((a, b) => {
      const diff = priority(a) - priority(b);
      if (diff !== 0) return diff;
      const aGoogleOrMs = /google|microsoft/i.test(a.name) ? 0 : 1;
      const bGoogleOrMs = /google|microsoft/i.test(b.name) ? 0 : 1;
      if (aGoogleOrMs !== bGoogleOrMs) return aGoogleOrMs - bGoogleOrMs;
      return a.name.localeCompare(b.name);
    });
}

export function getHindiVoices(voices: SpeechSynthesisVoice[]): SpeechSynthesisVoice[] {
  const priority = (v: SpeechSynthesisVoice): number => {
    const lang = v.lang.toLowerCase().replace('_', '-');
    const isGoogleOrMs = /google|microsoft/i.test(v.name);
    if (lang === 'hi-in' && isGoogleOrMs) return 0;
    if (lang === 'hi-in') return 1;
    if (lang.startsWith('hi') && isGoogleOrMs) return 2;
    if (lang.startsWith('hi')) return 3;
    return 4;
  };

  return voices
    .filter(
      (v) => v.lang.toLowerCase().startsWith('hi') || /\bhindi\b|हिन्दी/i.test(v.name),
    )
    .sort((a, b) => {
      const diff = priority(a) - priority(b);
      if (diff !== 0) return diff;
      return a.name.localeCompare(b.name);
    });
}

export function resolveVoiceForSelection(
  voices: SpeechSynthesisVoice[],
  voiceLanguage: VoiceLanguage,
  selectedVoiceURI: string,
): {
  voice: SpeechSynthesisVoice | null;
  isHindiFallbackToEnglish: boolean;
} {
  const englishVoices = getEnglishVoices(voices);
  const bestEnglish =
    englishVoices.find((v) => v.default) ??
    englishVoices[0] ??
    voices.find((v) => v.default) ??
    voices[0] ??
    null;

  if (voiceLanguage === 'hi') {
    const hindiVoices = getHindiVoices(voices);
    if (hindiVoices.length > 0) {
      const chosen =
        (selectedVoiceURI && hindiVoices.find((v) => v.voiceURI === selectedVoiceURI)) ||
        hindiVoices[0];
      return { voice: chosen, isHindiFallbackToEnglish: false };
    }
    return { voice: bestEnglish, isHindiFallbackToEnglish: true };
  }

  const chosenEnglish =
    (selectedVoiceURI && englishVoices.find((v) => v.voiceURI === selectedVoiceURI)) ||
    bestEnglish;

  return { voice: chosenEnglish, isHindiFallbackToEnglish: false };
}

export function convertMathSymbolsToSpokenWords(
  input: string,
  voiceLanguage: VoiceLanguage,
): string {
  if (!input) return '';

  const words =
    voiceLanguage === 'hi'
      ? {
          plus: ' प्लस ',
          minus: ' माइनस ',
          times: ' टाइम्स ',
          dividedBy: ' डिवाइड बाय ',
          equals: ' इक्वल्स ',
          squared: ' स्क्वेयर्ड ',
          cubed: ' क्यूब्ड ',
          powerOf: ' की पावर ',
          sqrt: ' स्क्वेयर रूट ऑफ ',
          percent: ' परसेंट ',
          plusOrMinus: ' प्लस या माइनस ',
          notEqual: ' इक्वल नहीं है ',
          lessEqual: ' छोटा या बराबर है ',
          greaterEqual: ' बड़ा या बराबर है ',
          approx: ' लगभग बराबर है ',
          pi: ' पाई ',
        }
      : {
          plus: ' plus ',
          minus: ' minus ',
          times: ' times ',
          dividedBy: ' divided by ',
          equals: ' equals ',
          squared: ' squared ',
          cubed: ' cubed ',
          powerOf: ' to the power of ',
          sqrt: ' square root of ',
          percent: ' percent ',
          plusOrMinus: ' plus or minus ',
          notEqual: ' is not equal to ',
          lessEqual: ' is less than or equal to ',
          greaterEqual: ' is greater than or equal to ',
          approx: ' is approximately equal to ',
          pi: ' pi ',
        };

  let text = input
    .replace(/\$\$/g, ' ')
    .replace(/\$/g, ' ')
    .replace(/\r?\n+/g, '. ');

  text = text
    .replace(/√\s*\(([^)]+)\)/g, `${words.sqrt}$1 `)
    .replace(/√\s*([a-zA-Z0-9]+)/g, `${words.sqrt}$1 `)
    .replace(/√/g, words.sqrt)
    .replace(/²|\^2\b/g, words.squared)
    .replace(/³|\^3\b/g, words.cubed)
    .replace(/\^\s*\(([^)]+)\)/g, `${words.powerOf}$1 `)
    .replace(/\^\s*([a-zA-Z0-9]+)/g, `${words.powerOf}$1 `);

  text = text
    .replace(/±/g, words.plusOrMinus)
    .replace(/×|\*/g, words.times)
    .replace(/÷/g, words.dividedBy)
    .replace(/(\w|\))\s*\/\s*(\w|\()/g, `$1${words.dividedBy}$2`)
    .replace(/\//g, words.dividedBy)
    .replace(/\+/g, words.plus)
    .replace(/≠/g, words.notEqual)
    .replace(/≤/g, words.lessEqual)
    .replace(/≥/g, words.greaterEqual)
    .replace(/≈/g, words.approx)
    .replace(/=/g, words.equals)
    .replace(/%/g, words.percent)
    .replace(/π/g, words.pi);

  // Minus sign: between operands, after whitespace before digit/variable, or at start
  text = text
    .replace(/(^|[\s(=\[,،۔])-\s*(?=[a-zA-Z0-9(])/g, `$1${words.minus.trimStart()}`)
    .replace(/([a-zA-Z0-9)])\s+-\s+(?=[a-zA-Z0-9(])/g, `$1${words.minus}`)
    .replace(/(\d)\s*-\s*(\d)/g, `$1${words.minus}$2`);

  return text.replace(/\s+/g, ' ').trim();
}

export function splitIntoShortSentences(text: string): string[] {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];

  // Split on sentence boundaries (., ।, ?, !, ;) without breaking decimals like 2.5
  const rawParts = cleaned
    .split(/(?<!\d)(?<=[.?!।;])\s+|(?<=[।?!;])/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  const shortSentences: string[] = [];
  for (const part of rawParts) {
    if (part.length <= 140) {
      shortSentences.push(part);
      continue;
    }

    // Break long clauses on comma or Urdu comma
    const subParts = part
      .split(/(?<=[,،])\s+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    let buffer = '';
    for (const sub of subParts) {
      if (buffer && buffer.length + sub.length + 1 > 140) {
        shortSentences.push(buffer);
        buffer = sub;
      } else {
        buffer = buffer ? `${buffer} ${sub}` : sub;
      }
    }
    if (buffer) {
      shortSentences.push(buffer);
    }
  }

  return shortSentences.length > 0 ? shortSentences : [cleaned];
}

export function buildVoiceSegmentsFromSolution(
  solution: SolveQuestionResponse,
  voiceLanguage: VoiceLanguage,
  cachedNarration?: VoiceNarrationCache,
): VoiceSegmentItem[] {
  const totalSteps = solution.steps.length;

  const segments: VoiceSegmentItem[] = solution.steps.map((step, idx) => {
    let rawText = '';

    if (solution.language === 'ur' && voiceLanguage === 'hi') {
      // Use inline spokenHindi from the same solve call, fallback silently if missing
      rawText =
        step.spokenHindi?.trim() ||
        [step.title, step.explanation, step.working].filter(Boolean).join('. ');
    } else if (solution.language !== voiceLanguage && cachedNarration?.steps[idx]) {
      rawText = cachedNarration.steps[idx];
    } else {
      const stepPrefix = voiceLanguage === 'hi' ? `स्टेप ${idx + 1}.` : `Step ${idx + 1}.`;
      rawText = [stepPrefix, step.title, step.explanation, step.working]
        .filter((part) => part && part.trim().length > 0)
        .join('. ');
    }

    const spoken = convertMathSymbolsToSpokenWords(rawText, voiceLanguage);

    return {
      label: `Step ${idx + 1} of ${totalSteps}`,
      sentences: splitIntoShortSentences(spoken),
      stepIndex: idx,
    };
  });

  if (solution.finalAnswer) {
    let rawFinal = '';

    if (solution.language === 'ur' && voiceLanguage === 'hi') {
      rawFinal =
        solution.finalAnswerSpokenHindi?.trim() ||
        `फाइनल आंसर: ${solution.finalAnswer}`;
    } else if (solution.language !== voiceLanguage && cachedNarration?.finalAnswer) {
      rawFinal = cachedNarration.finalAnswer;
    } else {
      rawFinal =
        voiceLanguage === 'hi'
          ? `फाइनल आंसर: ${solution.finalAnswer}`
          : `Final Answer: ${solution.finalAnswer}`;
    }

    const spokenFinal = convertMathSymbolsToSpokenWords(rawFinal, voiceLanguage);

    segments.push({
      label: 'Final Answer',
      sentences: splitIntoShortSentences(spokenFinal),
      stepIndex: totalSteps,
    });
  }

  return segments;
}
