const SUPERSCRIPT_MAP: Record<string, string> = {
  '⁰': '0',
  '¹': '1',
  '²': '2',
  '³': '3',
  '⁴': '4',
  '⁵': '5',
  '⁶': '6',
  '⁷': '7',
  '⁸': '8',
  '⁹': '9',
  '⁺': '+',
  '⁻': '-',
  'ⁿ': 'n',
};

const UNIT_WORD_SET = new Set([
  'km',
  'm',
  'cm',
  'mm',
  'mi',
  'ft',
  'in',
  'yd',
  'kg',
  'g',
  'mg',
  'lb',
  'oz',
  'l',
  'ml',
  'hr',
  'hrs',
  'h',
  'min',
  'mins',
  's',
  'sec',
  'secs',
  'day',
  'days',
  'year',
  'years',
  'percent',
  'area',
  'perimeter',
  'volume',
  'radius',
  'diameter',
  'speed',
  'distance',
  'time',
  'total',
  'average',
  'mean',
  'median',
  'mode',
  'profit',
  'loss',
  'discount',
  'price',
  'cost',
  'rate',
  'interest',
  'sum',
  'difference',
  'answer',
  'or',
  'and',
  'to',
  'of',
  'per',
  'by',
  'units',
  'unit',
  'sq',
  'cube',
]);

function replaceUnicodeSuperscripts(expr: string): string {
  return expr.replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻ⁿ]+/g, (seq) => {
    const mapped = Array.from(seq)
      .map((ch) => SUPERSCRIPT_MAP[ch] ?? ch)
      .join('');
    return mapped.length === 1 ? `^${mapped}` : `^{${mapped}}`;
  });
}

function replaceSquareRoots(expr: string): string {
  let out = expr;

  // Replace √( ... ) or sqrt( ... ) handling nested parentheses
  const rootPrefixes = ['√(', 'sqrt('];
  for (const prefix of rootPrefixes) {
    let idx = out.indexOf(prefix);
    while (idx !== -1) {
      const startContent = idx + prefix.length;
      let depth = 1;
      let cursor = startContent;
      while (cursor < out.length && depth > 0) {
        if (out[cursor] === '(') depth++;
        else if (out[cursor] === ')') depth--;
        cursor++;
      }
      if (depth === 0) {
        const inner = out.slice(startContent, cursor - 1);
        out = `${out.slice(0, idx)}\\sqrt{${inner}}${out.slice(cursor)}`;
        idx = out.indexOf(prefix, idx + 6);
      } else {
        break;
      }
    }
  }

  // Replace √number or √variable like √16 or √x
  out = out.replace(/√([0-9]+(?:\.[0-9]+)?|[a-zA-Z])/g, '\\sqrt{$1}');
  return out;
}

function findMatchingParenBackward(str: string, closeIdx: number): number {
  let depth = 1;
  let i = closeIdx - 1;
  while (i >= 0) {
    if (str[i] === ')') depth++;
    else if (str[i] === '(') {
      depth--;
      if (depth === 0) return i;
    }
    i--;
  }
  return -1;
}

function findMatchingParenForward(str: string, openIdx: number): number {
  let depth = 1;
  let i = openIdx + 1;
  while (i < str.length) {
    if (str[i] === '(') depth++;
    else if (str[i] === ')') {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function replaceFractions(expr: string): string {
  let out = expr;
  let searchFrom = 0;

  while (searchFrom < out.length) {
    const slashIdx = out.indexOf('/', searchFrom);
    if (slashIdx === -1) break;

    // Skip slashes inside \text{...}
    const beforeSlice = out.slice(0, slashIdx);
    const lastTextOpen = beforeSlice.lastIndexOf('\\text{');
    const lastBraceClose = beforeSlice.lastIndexOf('}');
    if (lastTextOpen > lastBraceClose) {
      searchFrom = slashIdx + 1;
      continue;
    }

    // Find numerator immediately before slash (allowing spaces)
    let leftEnd = slashIdx - 1;
    while (leftEnd >= 0 && out[leftEnd] === ' ') leftEnd--;
    if (leftEnd < 0) {
      searchFrom = slashIdx + 1;
      continue;
    }

    let leftStart = leftEnd;
    let stripLeftParens = false;
    if (out[leftEnd] === ')') {
      const openIdx = findMatchingParenBackward(out, leftEnd);
      if (openIdx === -1) {
        searchFrom = slashIdx + 1;
        continue;
      }
      leftStart = openIdx;
      stripLeftParens = true;
    } else {
      while (leftStart >= 0 && /[a-zA-Z0-9._^{}\\]/.test(out[leftStart])) {
        leftStart--;
      }
      leftStart++;
    }

    // Find denominator immediately after slash (allowing spaces)
    let rightStart = slashIdx + 1;
    while (rightStart < out.length && out[rightStart] === ' ') rightStart++;
    if (rightStart >= out.length) {
      searchFrom = slashIdx + 1;
      continue;
    }

    let rightEnd = rightStart;
    let stripRightParens = false;
    if (out[rightStart] === '(') {
      const closeIdx = findMatchingParenForward(out, rightStart);
      if (closeIdx === -1) {
        searchFrom = slashIdx + 1;
        continue;
      }
      rightEnd = closeIdx;
      stripRightParens = true;
    } else {
      while (rightEnd < out.length && /[a-zA-Z0-9._^{}\\]/.test(out[rightEnd])) {
        rightEnd++;
      }
      rightEnd--;
    }

    if (leftStart > leftEnd || rightStart > rightEnd) {
      searchFrom = slashIdx + 1;
      continue;
    }

    let numerator = out.slice(leftStart, leftEnd + 1).trim();
    let denominator = out.slice(rightStart, rightEnd + 1).trim();

    if (stripLeftParens && numerator.startsWith('(') && numerator.endsWith(')')) {
      numerator = numerator.slice(1, -1).trim();
    }
    if (stripRightParens && denominator.startsWith('(') && denominator.endsWith(')')) {
      denominator = denominator.slice(1, -1).trim();
    }

    // Keep unit ratios like km/h or m/s intact as upright text
    const isUnitPair =
      /^[a-zA-Z]+$/.test(numerator) &&
      /^[a-zA-Z]+$/.test(denominator) &&
      (UNIT_WORD_SET.has(numerator.toLowerCase()) || UNIT_WORD_SET.has(denominator.toLowerCase()));

    if (isUnitPair) {
      searchFrom = slashIdx + 1;
      continue;
    }

    const replacement = `\\frac{${numerator}}{${denominator}}`;
    out = `${out.slice(0, leftStart)}${replacement}${out.slice(rightEnd + 1)}`;
    searchFrom = leftStart + replacement.length;
  }

  return out;
}

function wrapStandaloneWords(expr: string): string {
  // Wrap plain English words (2+ letters not preceded by backslash) in \text{...}
  return expr.replace(/(^|[^\\a-zA-Z])([a-zA-Z]{2,}(?:\/[a-zA-Z]+)?)/g, (full, prefix: string, word: string) => {
    const lower = word.toLowerCase();
    // Preserve standard math functions
    if (['sin', 'cos', 'tan', 'log', 'ln', 'sqrt', 'frac', 'text', 'pm', 'times', 'div', 'pi', 'le', 'ge', 'neq', 'approx'].includes(lower)) {
      return full;
    }
    if (UNIT_WORD_SET.has(lower) || word.includes('/') || word.length >= 2) {
      return `${prefix}\\text{${word}}`;
    }
    return full;
  });
}

export function plainMathToLatex(rawInput: string): string {
  let expr = rawInput.trim();
  if (!expr) return '';

  // Strip accidental $ delimiters if any leaked
  expr = expr.replace(/^\$\$|\$\$$/g, '').replace(/^\$|\$$/g, '').trim();

  // If the string already contains LaTeX commands, only normalize symbols lightly
  if (/\\(?:frac|sqrt|times|div|pm|text)\b/.test(expr)) {
    return expr;
  }

  expr = replaceUnicodeSuperscripts(expr);
  expr = replaceSquareRoots(expr);

  expr = expr
    .replace(/×/g, ' \\times ')
    .replace(/÷/g, ' \\div ')
    .replace(/±/g, ' \\pm ')
    .replace(/≤/g, ' \\le ')
    .replace(/≥/g, ' \\ge ')
    .replace(/≠/g, ' \\neq ')
    .replace(/≈/g, ' \\approx ')
    .replace(/π/g, '\\pi ')
    .replace(/°/g, '^\\circ ')
    .replace(/%/g, '\\%');

  expr = replaceFractions(expr);
  expr = wrapStandaloneWords(expr);

  return expr.replace(/\s{2,}/g, ' ').trim();
}
