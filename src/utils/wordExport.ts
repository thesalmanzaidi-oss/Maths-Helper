import {
  AlignmentType,
  BorderStyle,
  Document,
  Packer,
  Paragraph,
  ShadingType,
  TextRun,
} from 'docx';
import type { SolveMathsResponse } from './api';

const FONT_FAMILY = 'Calibri';
const BODY_SIZE_HALF_PT = 24; // 12 pt
const HEADING_SIZE_HALF_PT = 28; // 14 pt
const TITLE_SIZE_HALF_PT = 40; // 20 pt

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

export async function downloadSolutionAsWord(solution: SolveMathsResponse): Promise<void> {
  const isoDate = getTodayIsoDate();
  const displayDate = getFormattedDisplayDate();

  const stepParagraphs: Paragraph[] = [];

  solution.steps.forEach((step, index) => {
    stepParagraphs.push(
      new Paragraph({
        spacing: { before: 180, after: 60 },
        children: [
          new TextRun({
            text: `Step ${index + 1}: ${step.title}`,
            bold: true,
            font: FONT_FAMILY,
            size: BODY_SIZE_HALF_PT,
            color: '0F172A',
          }),
        ],
      }),
    );

    if (step.explanation) {
      stepParagraphs.push(
        new Paragraph({
          spacing: { after: step.working ? 60 : 120 },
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

    if (step.working) {
      const lines = step.working.split('\n').filter((l) => l.trim().length > 0);
      lines.forEach((line, lineIdx) => {
        stepParagraphs.push(
          new Paragraph({
            indent: { left: 360 },
            spacing: { after: lineIdx === lines.length - 1 ? 140 : 40 },
            children: [
              new TextRun({
                text: line.trim(),
                font: FONT_FAMILY,
                size: BODY_SIZE_HALF_PT,
                color: '0F172A',
              }),
            ],
          }),
        );
      });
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
          // a) Title: "Maths Solution"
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

          // b) Date
          new Paragraph({
            spacing: { after: 280 },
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
                size: 22, // 11 pt
                color: '64748B',
              }),
            ],
          }),

          // c) The Question
          new Paragraph({
            spacing: { before: 120, after: 80 },
            children: [
              new TextRun({
                text: 'Question',
                bold: true,
                font: FONT_FAMILY,
                size: HEADING_SIZE_HALF_PT,
                color: '0F172A',
              }),
            ],
          }),
          new Paragraph({
            spacing: { after: 260 },
            children: [
              new TextRun({
                text: solution.question,
                font: FONT_FAMILY,
                size: BODY_SIZE_HALF_PT,
                color: '1E293B',
              }),
            ],
          }),

          // d) Step-by-step solution
          new Paragraph({
            spacing: { before: 80, after: 80 },
            children: [
              new TextRun({
                text: 'Step-by-Step Solution',
                bold: true,
                font: FONT_FAMILY,
                size: HEADING_SIZE_HALF_PT,
                color: '0F172A',
              }),
            ],
          }),
          ...stepParagraphs,

          // e) Final Answer in bold inside a shaded box
          new Paragraph({
            spacing: { before: 240, after: 120 },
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
              }),
            ],
          }),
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
