import katex from 'katex';
import { plainMathToLatex } from '../utils/mathFormat';

interface TextSegment {
  type: 'text' | 'inline-math' | 'block-math';
  content: string;
}

function parseMathSegments(input: string): TextSegment[] {
  const segments: TextSegment[] = [];
  // Match $...$ / $$...$$ OR standalone inline math tokens like √(b² - 4ac), √16, 3/4, x², x^2
  const pattern =
    /\$\$([\s\S]+?)\$\$|\$([^$\n]+?)\$|(\b\d+\/\d+\b|√\([^)]+\)|√\d+|√[a-zA-Z]|[a-zA-Z0-9)]+[⁰¹²³⁴⁵⁶⁷⁸⁹]+|\b[a-zA-Z0-9)]+\^(?:\([^)]+\)|[a-zA-Z0-9]+))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(input)) !== null) {
    if (match.index > lastIndex) {
      segments.push({
        type: 'text',
        content: input.slice(lastIndex, match.index),
      });
    }

    if (match[1] !== undefined) {
      segments.push({
        type: 'block-math',
        content: match[1].trim(),
      });
    } else if (match[2] !== undefined) {
      segments.push({
        type: 'inline-math',
        content: plainMathToLatex(match[2].trim()),
      });
    } else if (match[3] !== undefined) {
      segments.push({
        type: 'inline-math',
        content: plainMathToLatex(match[3].trim()),
      });
    }

    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < input.length) {
    segments.push({
      type: 'text',
      content: input.slice(lastIndex),
    });
  }

  return segments;
}

function renderKatexSafe(latex: string, displayMode: boolean): string | null {
  try {
    return katex.renderToString(latex, {
      displayMode,
      throwOnError: false,
      strict: false,
      trust: false,
    });
  } catch {
    return null;
  }
}

function isLongProseLine(line: string): boolean {
  const words = line.match(/[a-zA-Z]{2,}/g) ?? [];
  const hasMathOperator = /[=√^²³⁴⁵⁶⁷⁸⁹±×÷≤≥≠≈]|\d+\/\d+/.test(line);
  return words.length >= 5 && !hasMathOperator;
}

export function MathText({
  text,
  className = '',
}: {
  text: string;
  className?: string;
}) {
  if (!text) {
    return null;
  }

  const segments = parseMathSegments(text);

  return (
    <span className={className}>
      {segments.map((segment, idx) => {
        if (segment.type === 'text') {
          return <span key={idx}>{segment.content}</span>;
        }

        const isDisplay = segment.type === 'block-math';
        const html = renderKatexSafe(segment.content, isDisplay);

        if (!html) {
          return (
            <span key={idx} className="font-mono-nums">
              {segment.content}
            </span>
          );
        }

        return (
          <span
            key={idx}
            className={isDisplay ? 'block my-2 overflow-x-auto' : 'inline-block align-middle mx-0.5'}
            dangerouslySetInnerHTML={{ __html: html }}
          />
        );
      })}
    </span>
  );
}

export function MathBlock({
  working,
  className = '',
}: {
  working: string;
  className?: string;
}) {
  const lines = working
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) {
    return null;
  }

  return (
    <div className={`space-y-2 ${className}`}>
      {lines.map((line, idx) => {
        if (isLongProseLine(line)) {
          return (
            <p key={idx} className="text-base sm:text-lg text-slate-900 leading-relaxed">
              <MathText text={line} />
            </p>
          );
        }

        const latex = plainMathToLatex(line);
        const html = latex ? renderKatexSafe(latex, true) : null;

        if (!html) {
          return (
            <div key={idx} className="font-mono-nums text-slate-900 text-base py-0.5">
              {line}
            </div>
          );
        }

        return (
          <div
            key={idx}
            className="overflow-x-auto text-slate-900"
            dangerouslySetInnerHTML={{ __html: html }}
          />
        );
      })}
    </div>
  );
}
