import { useEffect, useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import {
  AlertCircle,
  Check,
  Copy,
  FileDown,
  ImagePlus,
  Loader2,
  RotateCcw,
  Sparkles,
  Trash2,
  WifiOff,
  X,
} from 'lucide-react';
import { MathBlock, MathText } from './components/MathText';
import {
  extractMathsFromImage,
  FriendlyRequestError,
  solveMathsProblem,
  type SolveMathsResponse,
} from './utils/api';
import { downloadSolutionAsWord } from './utils/wordExport';

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const ALLOWED_EXTENSIONS = /\.(jpe?g|png|webp)$/i;

const EXAMPLE_QUESTIONS = [
  'Solve for x: 2x + 5 = 17',
  'What is 25% of 480?',
  'A train travels 150 km in 2.5 hours. What is its average speed?',
];

interface PendingImage {
  file: File;
  previewUrl: string;
  mimeType: string;
  sizeLabel: string;
}

type LoadingPhase = 'idle' | 'extracting' | 'solving';

interface FriendlyErrorState {
  message: string;
  isOffline: boolean;
  retryTarget: 'extract' | 'solve';
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const kb = bytes / 1024;
  if (kb < 1024) {
    return `${Math.round(kb)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function resolveMimeType(file: File): string | null {
  if (ALLOWED_MIME_TYPES.has(file.type)) {
    return file.type;
  }
  if (!file.type && ALLOWED_EXTENSIONS.test(file.name)) {
    const lower = file.name.toLowerCase();
    if (lower.endsWith('.png')) return 'image/png';
    if (lower.endsWith('.webp')) return 'image/webp';
    return 'image/jpeg';
  }
  return null;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      if (commaIdx === -1) {
        reject(new Error('READ_FAILED'));
        return;
      }
      resolve(result.slice(commaIdx + 1));
    };
    reader.onerror = () => reject(new Error('READ_FAILED'));
    reader.readAsDataURL(file);
  });
}

function formatSolutionForCopy(solution: SolveMathsResponse): string {
  const stepLines = solution.steps.map((step, index) => {
    const parts = [`Step ${index + 1}: ${step.title}`];
    if (step.explanation) {
      parts.push(step.explanation);
    }
    if (step.working) {
      parts.push(step.working);
    }
    return parts.join('\n');
  });

  return [
    `Question: ${solution.question}`,
    '',
    ...stepLines,
    '',
    `Final Answer: ${solution.finalAnswer}`,
  ].join('\n\n');
}

export default function App() {
  const [typedProblem, setTypedProblem] = useState('');
  const [extractedProblem, setExtractedProblem] = useState('');
  const [hasExtractedFromImage, setHasExtractedFromImage] = useState(false);
  const [pendingImage, setPendingImage] = useState<PendingImage | null>(null);

  const [loadingPhase, setLoadingPhase] = useState<LoadingPhase>('idle');
  const [inputNotice, setInputNotice] = useState<string | null>(null);
  const [errorState, setErrorState] = useState<FriendlyErrorState | null>(null);
  const [solution, setSolution] = useState<SolveMathsResponse | null>(null);
  const [copied, setCopied] = useState(false);
  const [downloadingWord, setDownloadingWord] = useState(false);
  const [wordError, setWordError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const activePreviewUrlRef = useRef<string | null>(null);

  useEffect(() => {
    activePreviewUrlRef.current = pendingImage?.previewUrl ?? null;
  }, [pendingImage]);

  useEffect(() => {
    return () => {
      if (activePreviewUrlRef.current) {
        URL.revokeObjectURL(activePreviewUrlRef.current);
      }
      abortControllerRef.current?.abort();
    };
  }, []);

  const discardPendingImage = () => {
    setPendingImage((prev) => {
      if (prev?.previewUrl) {
        URL.revokeObjectURL(prev.previewUrl);
      }
      return null;
    });
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleImageFile = (file: File | undefined) => {
    if (!file) return;

    setInputNotice(null);
    setErrorState(null);

    const mimeType = resolveMimeType(file);
    if (!mimeType) {
      setInputNotice('Please upload a JPG, PNG or WEBP image.');
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }

    if (file.size > MAX_IMAGE_BYTES) {
      setInputNotice('This image is too large. Please upload an image smaller than 4 MB.');
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }

    discardPendingImage();
    const previewUrl = URL.createObjectURL(file);
    setPendingImage({
      file,
      previewUrl,
      mimeType,
      sizeLabel: formatFileSize(file.size),
    });
  };

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    handleImageFile(e.target.files?.[0]);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    handleImageFile(e.dataTransfer.files?.[0]);
  };

  const runImageExtraction = async (image: PendingImage): Promise<string | null> => {
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    setLoadingPhase('extracting');
    setInputNotice(null);
    setErrorState(null);

    try {
      const base64 = await fileToBase64(image.file);
      const result = await extractMathsFromImage(base64, image.mimeType, controller.signal);

      // Discard image from memory immediately after extraction
      discardPendingImage();

      if (!result.hasMathsProblem || !result.extractedText.trim()) {
        setInputNotice('No maths problem was found in the image. Please upload a clearer photo.');
        return null;
      }

      const cleaned = result.extractedText.trim();
      setExtractedProblem(cleaned);
      setHasExtractedFromImage(true);
      return cleaned;
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return null;
      }

      if (err instanceof FriendlyRequestError) {
        if (err.kind === 'INVALID_IMAGE') {
          discardPendingImage();
          setInputNotice('Please upload a JPG, PNG or WEBP image.');
          return null;
        }
        if (err.kind === 'IMAGE_TOO_LARGE') {
          discardPendingImage();
          setInputNotice('This image is too large. Please upload an image smaller than 4 MB.');
          return null;
        }
        if (err.kind === 'OFFLINE') {
          setErrorState({
            message: 'You seem to be offline. Please check your connection.',
            isOffline: true,
            retryTarget: 'extract',
          });
          return null;
        }
      }

      setErrorState({
        message: 'Something went wrong. Please try again in a moment.',
        isOffline: false,
        retryTarget: 'extract',
      });
      return null;
    } finally {
      setLoadingPhase('idle');
    }
  };

  const runSolve = async (combinedProblem: string) => {
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    setLoadingPhase('solving');
    setInputNotice(null);
    setErrorState(null);
    setWordError(null);

    try {
      const result = await solveMathsProblem(combinedProblem, controller.signal);
      setSolution(result);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return;
      }

      if (err instanceof FriendlyRequestError && err.kind === 'OFFLINE') {
        setErrorState({
          message: 'You seem to be offline. Please check your connection.',
          isOffline: true,
          retryTarget: 'solve',
        });
        return;
      }

      setErrorState({
        message: 'Something went wrong. Please try again in a moment.',
        isOffline: false,
        retryTarget: 'solve',
      });
    } finally {
      setLoadingPhase('idle');
    }
  };

  const handleSolveClick = async () => {
    if (loadingPhase !== 'idle') return;

    setInputNotice(null);
    setErrorState(null);
    setWordError(null);

    let currentExtracted = extractedProblem.trim();

    if (pendingImage) {
      const extracted = await runImageExtraction(pendingImage);
      if (!extracted) {
        return;
      }
      currentExtracted = extracted;
    }

    const combined = [typedProblem.trim(), currentExtracted].filter(Boolean).join('\n\n');
    if (!combined) {
      setInputNotice('Please type a problem or upload an image first.');
      return;
    }

    await runSolve(combined);
  };

  const handleExtractOnly = async () => {
    if (!pendingImage || loadingPhase !== 'idle') return;
    await runImageExtraction(pendingImage);
  };

  const handleTryAgain = async () => {
    if (loadingPhase !== 'idle') return;

    if (errorState?.retryTarget === 'extract' && pendingImage) {
      await runImageExtraction(pendingImage);
      return;
    }

    await handleSolveClick();
  };

  const handleClearAll = () => {
    abortControllerRef.current?.abort();
    discardPendingImage();
    setTypedProblem('');
    setExtractedProblem('');
    setHasExtractedFromImage(false);
    setLoadingPhase('idle');
    setInputNotice(null);
    setErrorState(null);
    setSolution(null);
    setCopied(false);
    setWordError(null);
  };

  const handleCopySolution = async () => {
    if (!solution) return;
    try {
      await navigator.clipboard.writeText(formatSolutionForCopy(solution));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Ignore clipboard failure silently
    }
  };

  const handleDownloadWord = async () => {
    if (!solution || downloadingWord) return;
    setDownloadingWord(true);
    setWordError(null);
    try {
      await downloadSolutionAsWord(solution);
    } catch {
      setWordError('Could not create the file. Please try again.');
    } finally {
      setDownloadingWord(false);
    }
  };

  const isBusy = loadingPhase !== 'idle';
  const hasAnyContent =
    Boolean(typedProblem.trim()) ||
    Boolean(extractedProblem.trim()) ||
    Boolean(pendingImage) ||
    Boolean(solution) ||
    Boolean(errorState) ||
    Boolean(inputNotice);

  return (
    <div className="min-h-screen bg-[#F7FAFC] text-slate-900 flex flex-col">
      {/* Top Bar */}
      <header className="bg-white border-b border-slate-200/80">
        <div className="max-w-3xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-4">
          <div className="flex items-center gap-2.5 min-w-0">
            <div
              className="w-9 h-9 rounded-lg bg-teal-600 text-white flex items-center justify-center shrink-0 font-display font-bold text-lg"
              aria-hidden="true"
            >
              ∑
            </div>
            <span className="font-display font-bold text-lg sm:text-xl tracking-tight text-slate-900 whitespace-nowrap shrink-0">
              Maths Helper
            </span>
          </div>

          {hasAnyContent && (
            <button
              type="button"
              onClick={handleClearAll}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <RotateCcw className="w-4 h-4" aria-hidden="true" />
              <span>Clear</span>
            </button>
          )}
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 w-full max-w-3xl mx-auto px-4 sm:px-6 py-6 sm:py-10 space-y-6">
        {/* Intro */}
        <section className="space-y-1.5">
          <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 text-balance">
            Step-by-step maths solutions
          </h1>
          <p className="text-slate-600 text-base leading-relaxed">
            Type a maths problem or upload a photo to get clear explanations and download the solution as a Word document.
          </p>
        </section>

        {/* Input Card */}
        <section
          aria-label="Maths problem input"
          className="bg-white border border-slate-200 rounded-2xl p-5 sm:p-6 shadow-xs space-y-5"
        >
          <div className="flex items-center justify-between gap-3">
            <label
              htmlFor="maths-problem-input"
              className="font-display font-semibold text-base text-slate-900"
            >
              Your Maths Problem
            </label>
          </div>

          {/* Primary Textarea */}
          <div>
            <textarea
              id="maths-problem-input"
              value={typedProblem}
              onChange={(e) => {
                setTypedProblem(e.target.value);
                if (inputNotice) setInputNotice(null);
              }}
              placeholder="Type a maths problem here (for example: 3/4 + 2/5, 2x + 5 = 17, or a word problem)"
              rows={4}
              disabled={isBusy}
              className="w-full rounded-xl border border-slate-200 bg-slate-50/50 px-4 py-3.5 text-base sm:text-lg text-slate-900 placeholder:text-slate-400 focus:bg-white focus:border-teal-600 focus:outline-none focus:ring-2 focus:ring-teal-600/20 transition-colors resize-y disabled:opacity-60"
            />
          </div>

          {/* 3 Example Questions */}
          <div className="space-y-2">
            <p className="text-xs font-medium text-slate-500">Try an example:</p>
            <div className="flex flex-wrap gap-2">
              {EXAMPLE_QUESTIONS.map((example) => (
                <button
                  key={example}
                  type="button"
                  disabled={isBusy}
                  onClick={() => {
                    setTypedProblem(example);
                    setInputNotice(null);
                    setErrorState(null);
                  }}
                  className="text-left text-sm text-slate-700 bg-slate-100 hover:bg-teal-50 hover:text-teal-800 border border-slate-200/80 hover:border-teal-200 rounded-lg px-3 py-2 transition-colors cursor-pointer disabled:opacity-50"
                >
                  {example}
                </button>
              ))}
            </div>
          </div>

          {/* Image Upload Section */}
          <div className="pt-1 border-t border-slate-100 space-y-3">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp"
              onChange={handleFileChange}
              className="sr-only"
              id="maths-image-upload"
              disabled={isBusy}
            />

            {!pendingImage ? (
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  if (!isBusy) setIsDragging(true);
                }}
                onDragLeave={() => setIsDragging(false)}
                onDrop={handleDrop}
                className={`rounded-xl border border-dashed transition-colors p-4 flex flex-col sm:flex-row items-center justify-between gap-3 ${
                  isDragging
                    ? 'border-teal-600 bg-teal-50/60'
                    : 'border-slate-300 bg-slate-50/40 hover:bg-slate-50'
                }`}
              >
                <div className="flex items-center gap-3 text-center sm:text-left">
                  <div className="w-10 h-10 rounded-lg bg-teal-50 text-teal-700 flex items-center justify-center shrink-0">
                    <ImagePlus className="w-5 h-5" aria-hidden="true" />
                  </div>
                  <div>
                    <p className="text-sm font-medium text-slate-800">
                      Upload a photo of a maths problem
                    </p>
                    <p className="text-xs text-slate-500">
                      JPG, PNG or WEBP · Max 4 MB
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => fileInputRef.current?.click()}
                  className="w-full sm:w-auto min-h-[44px] px-4 py-2 text-sm font-medium text-teal-700 bg-white border border-teal-200 hover:bg-teal-50 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                >
                  Choose Image
                </button>
              </div>
            ) : (
              <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <img
                    src={pendingImage.previewUrl}
                    alt="Uploaded maths problem preview"
                    className="w-16 h-16 rounded-lg object-cover border border-slate-200 bg-white shrink-0"
                  />
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-slate-900 truncate max-w-[200px] sm:max-w-[280px]">
                      {pendingImage.file.name}
                    </p>
                    <p className="text-xs text-slate-500 font-mono-nums">
                      {pendingImage.sizeLabel} · Ready to extract text
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={handleExtractOnly}
                    className="min-h-[40px] px-3.5 py-2 text-sm font-medium text-teal-700 bg-white border border-teal-200 hover:bg-teal-50 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                  >
                    Extract Text
                  </button>
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={discardPendingImage}
                    aria-label="Remove uploaded image"
                    className="min-h-[40px] inline-flex items-center gap-1.5 px-3 py-2 text-sm font-medium text-slate-600 hover:text-red-700 hover:bg-red-50 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                  >
                    <Trash2 className="w-4 h-4" aria-hidden="true" />
                    <span>Remove</span>
                  </button>
                </div>
              </div>
            )}

            {/* Editable Extracted Text Box */}
            {hasExtractedFromImage && (
              <div className="rounded-xl bg-teal-50/50 border border-teal-200/80 p-4 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="extracted-problem-input"
                    className="text-sm font-semibold text-teal-900"
                  >
                    Extracted from image (edit if needed)
                  </label>
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => {
                      setExtractedProblem('');
                      setHasExtractedFromImage(false);
                    }}
                    className="inline-flex items-center gap-1 text-xs font-medium text-slate-600 hover:text-slate-900 px-2 py-1 rounded hover:bg-white/80 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Remove</span>
                  </button>
                </div>
                <textarea
                  id="extracted-problem-input"
                  value={extractedProblem}
                  onChange={(e) => setExtractedProblem(e.target.value)}
                  rows={3}
                  disabled={isBusy}
                  className="w-full rounded-lg border border-teal-200 bg-white px-3.5 py-2.5 text-base text-slate-900 focus:border-teal-600 focus:outline-none focus:ring-2 focus:ring-teal-600/20 resize-y"
                />
                <p className="text-xs text-teal-800/80">
                  Original image cleared from memory. Only this text will be used to solve.
                </p>
              </div>
            )}
          </div>

          {/* Friendly Validation / Input Notice */}
          {inputNotice && (
            <div
              role="alert"
              className="flex items-start gap-2.5 rounded-xl bg-amber-50 border border-amber-200 px-4 py-3 text-sm text-amber-900"
            >
              <AlertCircle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" aria-hidden="true" />
              <p className="leading-relaxed">{inputNotice}</p>
            </div>
          )}

          {/* Primary Action Row */}
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 pt-1">
            <button
              type="button"
              disabled={isBusy}
              onClick={handleSolveClick}
              className="flex-1 min-h-[48px] inline-flex items-center justify-center gap-2 rounded-xl bg-teal-600 hover:bg-teal-700 active:bg-teal-800 text-white font-display font-semibold text-base px-6 py-3 transition-colors whitespace-nowrap cursor-pointer disabled:opacity-70 disabled:cursor-not-allowed"
            >
              {isBusy ? (
                <>
                  <Loader2 className="w-5 h-5 animate-spin" aria-hidden="true" />
                  <span>Preparing your solution...</span>
                </>
              ) : (
                <>
                  <Sparkles className="w-5 h-5" aria-hidden="true" />
                  <span>Solve</span>
                </>
              )}
            </button>

            <button
              type="button"
              onClick={handleClearAll}
              className="min-h-[48px] inline-flex items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 font-medium text-base px-5 py-3 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <RotateCcw className="w-4 h-4" aria-hidden="true" />
              <span>Clear</span>
            </button>
          </div>
        </section>

        {/* Loading Card */}
        {isBusy && (
          <section
            aria-live="polite"
            className="bg-white border border-slate-200 rounded-2xl p-6 sm:p-8 shadow-xs flex flex-col items-center justify-center text-center gap-3"
          >
            <Loader2 className="w-7 h-7 text-teal-600 animate-spin" aria-hidden="true" />
            <p className="font-display font-semibold text-lg text-slate-900">
              Preparing your solution...
            </p>
            <p className="text-sm text-slate-500">
              {loadingPhase === 'extracting'
                ? 'Reading the maths problem from your image'
                : 'Writing clear step-by-step explanations'}
            </p>
          </section>
        )}

        {/* Friendly Error Card */}
        {!isBusy && errorState && (
          <section
            role="alert"
            className="bg-white border border-red-200 rounded-2xl p-6 shadow-xs flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4"
          >
            <div className="flex items-start gap-3">
              {errorState.isOffline ? (
                <WifiOff className="w-6 h-6 text-red-600 shrink-0 mt-0.5" aria-hidden="true" />
              ) : (
                <AlertCircle className="w-6 h-6 text-red-600 shrink-0 mt-0.5" aria-hidden="true" />
              )}
              <div className="space-y-1">
                <p className="font-display font-semibold text-base text-slate-900">
                  {errorState.message}
                </p>
                <p className="text-sm text-slate-600">
                  Your input is still saved above.
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={handleTryAgain}
              className="min-h-[44px] px-5 py-2.5 rounded-xl bg-teal-600 hover:bg-teal-700 text-white font-medium text-sm transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              Try Again
            </button>
          </section>
        )}

        {/* Solution Card */}
        {!isBusy && !errorState && solution && (
          <section
            aria-label="Maths solution"
            className="bg-white border border-slate-200 rounded-2xl p-5 sm:p-7 shadow-xs space-y-6"
          >
            {!solution.isMathsProblem ? (
              <div className="flex items-start gap-3 py-2">
                <AlertCircle className="w-6 h-6 text-teal-600 shrink-0 mt-0.5" aria-hidden="true" />
                <div className="space-y-1">
                  <h2 className="font-display font-semibold text-lg text-slate-900">
                    I can only help with maths problems.
                  </h2>
                  <p className="text-sm text-slate-600">
                    Please enter an arithmetic, fraction, percentage, ratio, algebra, geometry, or word problem.
                  </p>
                </div>
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-slate-100">
                  <h2 className="font-display font-bold text-xl text-slate-900">
                    Step-by-Step Solution
                  </h2>

                  <button
                    type="button"
                    onClick={handleCopySolution}
                    className="min-h-[40px] inline-flex items-center gap-2 px-3.5 py-2 text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200/80 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {copied ? (
                      <>
                        <Check className="w-4 h-4 text-teal-600" aria-hidden="true" />
                        <span className="text-teal-700">Copied</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-4 h-4" aria-hidden="true" />
                        <span>Copy solution</span>
                      </>
                    )}
                  </button>
                </div>

                {/* Question */}
                <div className="rounded-xl bg-slate-50 border border-slate-200/70 px-4 py-3 space-y-1">
                  <p className="text-xs font-semibold text-slate-500">Question</p>
                  <p className="text-base font-medium text-slate-900 leading-relaxed">
                    <MathText text={solution.question} />
                  </p>
                </div>

                {/* Numbered Steps */}
                <ol className="divide-y divide-slate-100">
                  {solution.steps.map((step, index) => (
                    <li key={index} className="py-5 first:pt-1 last:pb-1 space-y-2.5">
                      <div className="flex items-baseline gap-2.5">
                        <span className="font-mono-nums text-xs font-semibold text-teal-700 shrink-0">
                          Step {index + 1}
                        </span>
                        <span className="text-slate-300" aria-hidden="true">
                          ·
                        </span>
                        <h3 className="font-display font-semibold text-base sm:text-lg text-slate-900">
                          <MathText text={step.title} />
                        </h3>
                      </div>

                      {step.explanation && (
                        <p className="text-slate-700 text-base leading-relaxed">
                          <MathText text={step.explanation} />
                        </p>
                      )}

                      {step.working && (
                        <div className="rounded-xl bg-slate-50 px-4 py-3 border border-slate-200/70">
                          <MathBlock working={step.working} />
                        </div>
                      )}
                    </li>
                  ))}
                </ol>

                {/* Highlighted Final Answer */}
                <div className="rounded-xl bg-teal-50/80 border border-teal-200 p-5 space-y-2">
                  <p className="font-display font-semibold text-sm text-teal-800">
                    Final Answer
                  </p>
                  <MathBlock
                    working={solution.finalAnswer}
                    className="text-lg sm:text-xl font-semibold text-teal-950"
                  />
                </div>

                {/* Word Download Section */}
                <div className="pt-2 space-y-3">
                  {wordError && (
                    <div
                      role="alert"
                      className="flex items-start gap-2.5 rounded-xl bg-red-50 border border-red-200 px-4 py-3 text-sm text-red-900"
                    >
                      <AlertCircle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" aria-hidden="true" />
                      <p>{wordError}</p>
                    </div>
                  )}

                  <button
                    type="button"
                    disabled={downloadingWord}
                    onClick={handleDownloadWord}
                    className="w-full min-h-[50px] inline-flex items-center justify-center gap-2.5 rounded-xl bg-sky-700 hover:bg-sky-800 active:bg-sky-900 text-white font-display font-semibold text-base px-6 py-3 transition-colors whitespace-nowrap cursor-pointer disabled:opacity-70 disabled:cursor-not-allowed"
                  >
                    {downloadingWord ? (
                      <>
                        <Loader2 className="w-5 h-5 animate-spin" aria-hidden="true" />
                        <span>Creating Word file...</span>
                      </>
                    ) : (
                      <>
                        <FileDown className="w-5 h-5" aria-hidden="true" />
                        <span>Download as Word (.docx)</span>
                      </>
                    )}
                  </button>
                </div>
              </>
            )}
          </section>
        )}
      </main>
    </div>
  );
}
