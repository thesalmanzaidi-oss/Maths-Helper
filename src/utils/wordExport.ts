import {
  AlignmentType,
  BorderStyle,
  Document,
  Packer,
  Paragraph,
  ShadingType,
  TextRun,
} from 'docx';
import type { SolveQuestionResponse } from './api';

const FONT_FAMILY = 'Calibri';
const URDU_FONT_FAMILY = 'Noto Naskh Arabic';
const BODY_SIZE_HALF_PT = 24; // 12 pt
const URDU_BODY_SIZE_HALF_PT = 26; // 13 pt for clear Urdu legibility
const HEADING_SIZE_HALF_PT = 28; // 14 pt
const TITLE_SIZE_HALF_PT = 40; // 20 pt

const URDU_CHAR_REGEX = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/;

export interface ExportQuestionItem {
  number: string;
  questionText: string;
  solution: SolveQuestionResponse;
}

function containsUrduScript(text: string): boolean {
  return URDU_CHAR_REGEX.test(text);
}

function buildMixedBidiRuns(
  text: string,
  options: { bold?: boolean; color: string; size?: number },
): TextRun[] {
  const size = options.size ?? URDU_BODY_SIZE_HALF_PT;
  const runs: TextRun[] = [];
  // Split into runs of Urdu-script characters/punctuation vs Latin/digits/math symbols
  const tokenPattern =
    /([\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF\u200C\u200D،۔؟؛\s]+)|([^\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]+)/g;
  let match: RegExpExecArray | null;

  while ((match = tokenPattern.exec(text)) !== null) {
    const chunk = match[0];
    if (!chunk) continue;
    const isUrduChunk = URDU_CHAR_REGEX.test(chunk);

    runs.push(
      new TextRun({
        text: chunk,
        bold: options.bold,
        font: URDU_FONT_FAMILY,
        size,
        color: options.color,
        rightToLeft: isUrduChunk,
      }),
    );
  }

  return runs.length > 0
    ? runs
    : [
        new TextRun({
          text,
          bold: options.bold,
          font: URDU_FONT_FAMILY,
          size,
          color: options.color,
          rightToLeft: true,
        }),
      ];
}

function getTodayIsoDate(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function getFormattedDisplayDate(): string {
  return new Date().toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
}

export async function downloadSolutionsAsWord(params: {
  methodSummary: string;
  items: ExportQuestionItem[];
}): Promise<void> {
  const isoDate = getTodayIsoDate();
  const displayDate = getFormattedDisplayDate();

  const methodText =
    params.methodSummary.trim() || 'Standard school-level mathematical method.';

  const questionBlocks: Paragraph[] = [];

  params.items.forEach((item, qIdx) => {
    const { solution } = item;
    const isUrduSolution =
      solution.language === 'ur' ||
      solution.steps.some(
        (s) => containsUrduScript(s.title) || containsUrduScript(s.explanation),
      );

    questionBlocks.push(
      new Paragraph({
        spacing: { before: qIdx === 0 ? 120 : 320, after: 80 },
        border:
          qIdx > 0
            ? {
                top: {
                  color: 'E2E8F0',
                  space: 10,
                  style: BorderStyle.SINGLE,
                  size: 6,
                },
              }
            : undefined,
        children: [
          new TextRun({
            text: `Question ${item.number}: ${item.questionText}`,
            bold: true,
            font: FONT_FAMILY,
            size: HEADING_SIZE_HALF_PT,
            color: '0F172A',
          }),
        ],
      }),
    );

    if (solution.methodUsed) {
      const methodIsUrdu = isUrduSolution && containsUrduScript(solution.methodUsed);
      questionBlocks.push(
        methodIsUrdu
          ? new Paragraph({
              bidirectional: true,
              alignment: AlignmentType.RIGHT,
              spacing: { after: 120 },
              children: buildMixedBidiRuns(solution.methodUsed, {
                color: '0F766E',
                size: URDU_BODY_SIZE_HALF_PT,
              }),
            })
          : new Paragraph({
              spacing: { after: 120 },
              children: [
                new TextRun({
                  text: `Method used: ${solution.methodUsed}`,
                  italics: true,
                  font: FONT_FAMILY,
                  size: 22, // 11 pt
                  color: '0F766E',
                }),
              ],
            }),
      );
    }

    if (solution.missingDiagramNote) {
      questionBlocks.push(
        new Paragraph({
          spacing: { after: 160 },
          children: [
            new TextRun({
              text: solution.missingDiagramNote,
              font: FONT_FAMILY,
              size: BODY_SIZE_HALF_PT,
              color: '475569',
            }),
          ],
        }),
      );
      return;
    }

    solution.steps.forEach((step, sIdx) => {
      const titleIsUrdu = isUrduSolution && containsUrduScript(step.title);

      if (titleIsUrdu) {
        questionBlocks.push(
          new Paragraph({
            bidirectional: true,
            alignment: AlignmentType.RIGHT,
            spacing: { before: 120, after: 40 },
            children: [
              new TextRun({
                text: `Step ${sIdx + 1}: `,
                bold: true,
                font: URDU_FONT_FAMILY,
                size: URDU_BODY_SIZE_HALF_PT,
                color: '0F766E',
                rightToLeft: false,
              }),
              ...buildMixedBidiRuns(step.title, {
                bold: true,
                color: '0F172A',
                size: URDU_BODY_SIZE_HALF_PT,
              }),
            ],
          }),
        );
      } else {
        questionBlocks.push(
          new Paragraph({
            spacing: { before: 120, after: 40 },
            children: [
              new TextRun({
                text: `Step ${sIdx + 1}: ${step.title}`,
                bold: true,
                font: FONT_FAMILY,
                size: BODY_SIZE_HALF_PT,
                color: '0F172A',
              }),
            ],
          }),
        );
      }

      if (step.explanation) {
        const explanationIsUrdu = isUrduSolution && containsUrduScript(step.explanation);

        if (explanationIsUrdu) {
          questionBlocks.push(
            new Paragraph({
              bidirectional: true,
              alignment: AlignmentType.RIGHT,
              spacing: { after: step.working ? 40 : 100 },
              children: buildMixedBidiRuns(step.explanation, {
                color: '334155',
                size: URDU_BODY_SIZE_HALF_PT,
              }),
            }),
          );
        } else {
          questionBlocks.push(
            new Paragraph({
              spacing: { after: step.working ? 40 : 100 },
              children: [
                new TextRun({
                  text: step.explanation,
                  font: FONT_FAMILY,
                  size: BODY_SIZE_HALF_PT,
                  color: '334155',
                }),
              ],
            }),
          );
        }
      }

      if (step.working) {
        const lines = step.working.split('\n').filter((l) => l.trim().length > 0);
        lines.forEach((line, lineIdx) => {
          questionBlocks.push(
            new Paragraph({
              alignment: AlignmentType.LEFT,
              indent: { left: 360 },
              spacing: { after: lineIdx === lines.length - 1 ? 100 : 40 },
              children: [
                new TextRun({
                  text: line.trim(),
                  font: FONT_FAMILY,
                  size: BODY_SIZE_HALF_PT,
                  color: '0F172A',
                  rightToLeft: false,
                }),
              ],
            }),
          );
        });
      }
    });

    if (solution.finalAnswer) {
      questionBlocks.push(
        new Paragraph({
          alignment: AlignmentType.LEFT,
          spacing: { before: 160, after: 140 },
          shading: {
            type: ShadingType.CLEAR,
            color: 'auto',
            fill: 'E6F4F1',
          },
          border: {
            top: { color: '99F6E4', space: 10, style: BorderStyle.SINGLE, size: 8 },
            bottom: { color: '99F6E4', space: 10, style: BorderStyle.SINGLE, size: 8 },
            left: { color: '99F6E4', space: 12, style: BorderStyle.SINGLE, size: 8 },
            right: { color: '99F6E4', space: 12, style: BorderStyle.SINGLE, size: 8 },
          },
          children: [
            new TextRun({
              text: `Final Answer: ${solution.finalAnswer}`,
              bold: true,
              font: FONT_FAMILY,
              size: BODY_SIZE_HALF_PT,
              color: '0F172A',
              rightToLeft: false,
            }),
          ],
        }),
      );
    }
  });

  const doc = new Document({
    sections: [
      {
        properties: {
          page: {
            margin: {
              top: 1440,
              right: 1440,
              bottom: 1440,
              left: 1440,
            },
          },
        },
        children: [
          // Title: "Maths Solution"
          new Paragraph({
            alignment: AlignmentType.LEFT,
            spacing: { after: 80 },
            children: [
              new TextRun({
                text: 'Maths Solution',
                bold: true,
                font: FONT_FAMILY,
                size: TITLE_SIZE_HALF_PT,
                color: '0F766E',
              }),
            ],
          }),

          // Date
          new Paragraph({
            spacing: { after: 240 },
            border: {
              bottom: {
                color: 'CBD5E1',
                space: 8,
                style: BorderStyle.SINGLE,
                size: 6,
              },
            },
            children: [
              new TextRun({
                text: `Date: ${displayDate}`,
                font: FONT_FAMILY,
                size: 22,
                color: '64748B',
              }),
            ],
          }),

          // Short "Method used" section
          new Paragraph({
            spacing: { before: 100, after: 60 },
            children: [
              new TextRun({
                text: 'Method Used',
                bold: true,
                font: FONT_FAMILY,
                size: HEADING_SIZE_HALF_PT,
                color: '0F172A',
              }),
            ],
          }),
          new Paragraph({
            spacing: { after: 220 },
            children: [
              new TextRun({
                text: methodText,
                font: FONT_FAMILY,
                size: BODY_SIZE_HALF_PT,
                color: '334155',
              }),
            ],
          }),

          ...questionBlocks,
        ],
      },
    ],
  });

  const blob = await Packer.toBlob(doc);
  const url = URL.createObjectURL(blob);

  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = `Maths_Solution_${isoDate}.docx`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
