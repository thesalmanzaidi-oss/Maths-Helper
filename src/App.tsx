import { useEffect, useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  BookOpen,
  Check,
  Copy,
  Crop as CropIcon,
  FileDown,
  ImagePlus,
  Loader2,
  Pause,
  Play,
  Plus,
  RotateCcw,
  SkipBack,
  SkipForward,
  Sparkles,
  Square,
  Trash2,
  Volume2,
  WifiOff,
} from 'lucide-react';
import { ImageCropModal } from './components/ImageCropModal';
import { MathBlock, MathText } from './components/MathText';
import {
  analyzePageContent,
  detectQuestionLanguage,
  extractPageText,
  FriendlyRequestError,
  generateVoiceNarration,
  solveExerciseQuestion,
  type ExplanationLanguage,
  type SolveQuestionResponse,
  type VoiceLanguage,
  type VoiceNarrationCache,
} from './utils/api';
import { blobToBase64 } from './utils/cropUtils';
import {
  buildVoiceSegmentsFromSolution,
  containsUrduText,
  getEnglishVoices,
  getHindiVoices,
  isSpeechSynthesisSupported,
  resolveVoiceForSelection,
  type VoiceSegmentItem,
} from './utils/voiceTeaching';
import { downloadSolutionsAsWord, type ExportQuestionItem } from './utils/wordExport';

const MAX_IMAGES = 3;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_SOLVE_QUESTIONS = 15;
const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
]);
const ALLOWED_EXTENSIONS = /\.(jpe?g|png|webp|heic|heif)$/i;

const EXAMPLE_QUESTIONS = [
  'Solve for x: 2x + 5 = 17',
  'What is 25% of 480?',
  'A train travels 150 km in 2.5 hours. What is its average speed?',
];

type AppStage = 'upload' | 'review' | 'solutions';

interface CroppedImageItem {
  id: string;
  name: string;
  originalFile: File;
  croppedBlob: Blob;
  previewUrl: string;
  mimeType: string;
  originalSizeLabel: string;
  sizeLabel: string;
}

interface CropSession {
  mode: 'add' | 'recrop';
  targetId?: string;
  file: File;
  queueIndex: number;
  queueTotal: number;
  remainingFiles: File[];
}

interface ReviewQuestionItem {
  id: string;
  number: string;
  text: string;
  selected: boolean;
}

interface QuestionSolveState {
  id: string;
  number: string;
  questionText: string;
  status: 'pending' | 'solving' | 'done' | 'error';
  solution?: SolveQuestionResponse;
  errorMessage?: string;
  isOfflineError?: boolean;
  cachedHindiNarration?: VoiceNarrationCache;
  cachedEnglishNarration?: VoiceNarrationCache;
}

interface FriendlyErrorState {
  message: string;
  isOffline: boolean;
  action: 'extract_and_analyze' | 'solve_single';
}

interface VoiceSessionState {
  questionId: string;
  questionNumber: string;
  segmentIndex: number;
  stepIndex: number;
  segments: VoiceSegmentItem[];
  voiceLanguage: VoiceLanguage;
  status: 'playing' | 'paused';
  hindiFallbackNote: boolean;
}

const VOICE_SPEED_OPTIONS = [0.75, 0.9, 1, 1.25];

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function resolveMimeType(file: File): string | null {
  const lowerType = file.type.toLowerCase();
  if (ALLOWED_MIME_TYPES.has(lowerType)) {
    return lowerType;
  }
  if ((!file.type || file.type === 'application/octet-stream') && ALLOWED_EXTENSIONS.test(file.name)) {
    const lower = file.name.toLowerCase();
    if (lower.endsWith('.png')) return 'image/png';
    if (lower.endsWith('.webp')) return 'image/webp';
    if (lower.endsWith('.heic')) return 'image/heic';
    if (lower.endsWith('.heif')) return 'image/heif';
    return 'image/jpeg';
  }
  return null;
}

function makeId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function formatAllSolutionsForCopy(
  methodSummary: string,
  items: ExportQuestionItem[],
): string {
  const header = [
    'Maths Solution',
    `Method Used: ${methodSummary.trim() || 'Standard school method'}`,
  ];

  const blocks = items.map((item) => {
    const { solution } = item;
    if (solution.missingDiagramNote) {
      return `Question ${item.number}: ${item.questionText}\nMethod used: ${solution.methodUsed}\n${solution.missingDiagramNote}`;
    }
    const stepsText = solution.steps
      .map((s, idx) => {
        const lines = [`Step ${idx + 1}: ${s.title}`];
        if (s.explanation) lines.push(s.explanation);
        if (s.working) lines.push(s.working);
        return lines.join('\n');
      })
      .join('\n\n');

    return [
      `Question ${item.number}: ${item.questionText}`,
      solution.methodUsed ? `Method used: ${solution.methodUsed}` : '',
      stepsText,
      `Final Answer: ${solution.finalAnswer}`,
    ]
      .filter(Boolean)
      .join('\n\n');
  });

  return [...header, ...blocks].join('\n\n---\n\n');
}

export default function App() {
  const [stage, setStage] = useState<AppStage>('upload');

  // Stage 1 state
  const [typedProblem, setTypedProblem] = useState('');
  const [uploadedImages, setUploadedImages] = useState<CroppedImageItem[]>([]);
  const [cropSession, setCropSession] = useState<CropSession | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [inputNotice, setInputNotice] = useState<string | null>(null);
  const [extractStatusText, setExtractStatusText] = useState<string | null>(null);
  const [stage1Error, setStage1Error] = useState<FriendlyErrorState | null>(null);

  // Stage 2 state (Review)
  const [detectedPageLanguage, setDetectedPageLanguage] = useState<ExplanationLanguage>('en');
  const [methodSummary, setMethodSummary] = useState('');
  const [methodGuide, setMethodGuide] = useState('');
  const [workedExamples, setWorkedExamples] = useState<string[]>([]);
  const [reviewQuestions, setReviewQuestions] = useState<ReviewQuestionItem[]>([]);
  const [cameFromDirectText, setCameFromDirectText] = useState(false);

  // Stage 3 state (Solutions & Voice Teaching)
  const [solveStates, setSolveStates] = useState<QuestionSolveState[]>([]);
  const [solvingProgress, setSolvingProgress] = useState<{
    current: number;
    total: number;
  } | null>(null);
  const [copiedAll, setCopiedAll] = useState(false);
  const [downloadingWord, setDownloadingWord] = useState(false);
  const [wordError, setWordError] = useState<string | null>(null);
  const [availableVoices, setAvailableVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [voiceLanguage, setVoiceLanguage] = useState<VoiceLanguage>('en');
  const [selectedEnglishVoiceURI, setSelectedEnglishVoiceURI] = useState<string>('');
  const [selectedHindiVoiceURI, setSelectedHindiVoiceURI] = useState<string>('');
  const [preparingVoiceQuestionId, setPreparingVoiceQuestionId] = useState<string | null>(null);
  const [voiceSession, setVoiceSession] = useState<VoiceSessionState | null>(null);
  const [speechRate, setSpeechRate] = useState<number>(1);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const voiceAbortRef = useRef<AbortController | null>(null);
  const previewUrlsRef = useRef<string[]>([]);
  const voiceTokenRef = useRef<number>(0);

  useEffect(() => {
    previewUrlsRef.current = uploadedImages.map((img) => img.previewUrl);
  }, [uploadedImages]);

  useEffect(() => {
    if (!isSpeechSynthesisSupported()) return;

    const loadVoices = () => {
      const list = window.speechSynthesis.getVoices();
      setAvailableVoices(list);
    };

    loadVoices();
    window.speechSynthesis.addEventListener('voiceschanged', loadVoices);
    return () => {
      window.speechSynthesis.removeEventListener('voiceschanged', loadVoices);
    };
  }, []);

  useEffect(() => {
    return () => {
      previewUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
      abortControllerRef.current?.abort();
      voiceAbortRef.current?.abort();
      voiceTokenRef.current += 1;
      if (isSpeechSynthesisSupported()) {
        window.speechSynthesis.cancel();
      }
    };
  }, []);

  const stopVoiceTeaching = () => {
    voiceTokenRef.current += 1;
    voiceAbortRef.current?.abort();
    voiceAbortRef.current = null;
    setPreparingVoiceQuestionId(null);
    if (isSpeechSynthesisSupported()) {
      window.speechSynthesis.cancel();
    }
    setVoiceSession(null);
  };

  const speakVoiceSegment = (
    questionId: string,
    questionNumber: string,
    segments: VoiceSegmentItem[],
    segmentIndex: number,
    targetVoiceLanguage: VoiceLanguage,
    rateToUse: number,
    preferredVoiceURI?: string,
  ) => {
    if (!isSpeechSynthesisSupported() || segmentIndex < 0 || segmentIndex >= segments.length) {
      stopVoiceTeaching();
      return;
    }

    voiceTokenRef.current += 1;
    const token = voiceTokenRef.current;
    window.speechSynthesis.cancel();

    const freshVoices = window.speechSynthesis.getVoices();
    const voicesPool = freshVoices.length > 0 ? freshVoices : availableVoices;
    const activeVoiceURI =
      preferredVoiceURI ??
      (targetVoiceLanguage === 'hi' ? selectedHindiVoiceURI : selectedEnglishVoiceURI);

    const { voice, isHindiFallbackToEnglish } = resolveVoiceForSelection(
      voicesPool,
      targetVoiceLanguage,
      activeVoiceURI,
    );

    const segment = segments[segmentIndex];
    const sentences = segment.sentences;

    setVoiceSession({
      questionId,
      questionNumber,
      segmentIndex,
      stepIndex: segment.stepIndex,
      segments,
      voiceLanguage: targetVoiceLanguage,
      status: 'playing',
      hindiFallbackNote: isHindiFallbackToEnglish,
    });

    if (sentences.length === 0) {
      if (segmentIndex + 1 < segments.length) {
        speakVoiceSegment(
          questionId,
          questionNumber,
          segments,
          segmentIndex + 1,
          targetVoiceLanguage,
          rateToUse,
          preferredVoiceURI,
        );
      } else {
        setVoiceSession(null);
      }
      return;
    }

    const speakSentenceAt = (sentenceIdx: number) => {
      if (voiceTokenRef.current !== token) return;
      if (sentenceIdx >= sentences.length) {
        if (segmentIndex + 1 < segments.length) {
          speakVoiceSegment(
            questionId,
            questionNumber,
            segments,
            segmentIndex + 1,
            targetVoiceLanguage,
            rateToUse,
            preferredVoiceURI,
          );
        } else {
          setVoiceSession(null);
        }
        return;
      }

      const sentence = sentences[sentenceIdx];
      const utterance = new SpeechSynthesisUtterance(sentence);
      if (voice) {
        utterance.voice = voice;
        utterance.lang = voice.lang;
      } else {
        utterance.lang = targetVoiceLanguage === 'hi' && !isHindiFallbackToEnglish ? 'hi-IN' : 'en-US';
      }
      utterance.rate = rateToUse;

      utterance.onend = () => {
        if (voiceTokenRef.current !== token) return;
        speakSentenceAt(sentenceIdx + 1);
      };

      utterance.onerror = (event) => {
        if (voiceTokenRef.current !== token) return;
        if (event.error === 'interrupted' || event.error === 'canceled') {
          return;
        }
        console.error('[Maths Helper] SpeechSynthesis error:', event.error);
        setVoiceSession(null);
      };

      try {
        window.speechSynthesis.speak(utterance);
      } catch (err) {
        console.error('[Maths Helper] SpeechSynthesis speak failed:', err);
        setVoiceSession(null);
      }
    };

    speakSentenceAt(0);
  };

  const handlePlayFromStep = async (
    item: QuestionSolveState,
    startStepIndex: number,
    overrides?: {
      voiceLanguage?: VoiceLanguage;
      voiceURI?: string;
      rate?: number;
    },
  ) => {
    if (!isSpeechSynthesisSupported() || !item.solution) return;
    const solution = item.solution;
    const targetVoiceLang = overrides?.voiceLanguage ?? voiceLanguage;
    const rateToUse = overrides?.rate ?? speechRate;
    const preferredVoiceURI =
      overrides?.voiceURI ??
      (targetVoiceLang === 'hi' ? selectedHindiVoiceURI : selectedEnglishVoiceURI);

    voiceTokenRef.current += 1;
    const activeToken = voiceTokenRef.current;
    voiceAbortRef.current?.abort();
    const controller = new AbortController();
    voiceAbortRef.current = controller;

    // Must cancel any prior speech synchronously on user tap
    window.speechSynthesis.cancel();

    let narrationCache: VoiceNarrationCache | undefined;

    if (solution.language === 'en' && targetVoiceLang === 'hi') {
      if (item.cachedHindiNarration) {
        narrationCache = item.cachedHindiNarration;
      } else {
        setPreparingVoiceQuestionId(item.id);
        try {
          narrationCache = await generateVoiceNarration(solution, 'hi', controller.signal);
          if (voiceTokenRef.current !== activeToken || controller.signal.aborted) return;
          setSolveStates((prev) =>
            prev.map((s) =>
              s.id === item.id ? { ...s, cachedHindiNarration: narrationCache } : s,
            ),
          );
        } catch (err) {
          if (controller.signal.aborted) return;
          console.error('[Maths Helper] Hindi voice narration fallback:', err);
          narrationCache = undefined;
        } finally {
          if (voiceTokenRef.current === activeToken) {
            setPreparingVoiceQuestionId(null);
          }
        }
      }
    } else if (solution.language === 'ur' && targetVoiceLang === 'en') {
      if (item.cachedEnglishNarration) {
        narrationCache = item.cachedEnglishNarration;
      } else {
        setPreparingVoiceQuestionId(item.id);
        try {
          narrationCache = await generateVoiceNarration(solution, 'en', controller.signal);
          if (voiceTokenRef.current !== activeToken || controller.signal.aborted) return;
          setSolveStates((prev) =>
            prev.map((s) =>
              s.id === item.id ? { ...s, cachedEnglishNarration: narrationCache } : s,
            ),
          );
        } catch (err) {
          if (controller.signal.aborted) return;
          console.error('[Maths Helper] English voice narration fallback:', err);
          narrationCache = undefined;
        } finally {
          if (voiceTokenRef.current === activeToken) {
            setPreparingVoiceQuestionId(null);
          }
        }
      }
    }

    if (voiceTokenRef.current !== activeToken || controller.signal.aborted) return;

    const segments = buildVoiceSegmentsFromSolution(solution, targetVoiceLang, narrationCache);
    if (segments.length === 0) return;

    const targetSegmentIndex = Math.max(
      0,
      segments.findIndex((seg) => seg.stepIndex === startStepIndex),
    );

    speakVoiceSegment(
      item.id,
      solution.number || item.number,
      segments,
      targetSegmentIndex,
      targetVoiceLang,
      rateToUse,
      preferredVoiceURI,
    );
  };

  const handlePauseVoiceTeaching = () => {
    if (!isSpeechSynthesisSupported() || !voiceSession) return;
    window.speechSynthesis.pause();
    setVoiceSession((prev) => (prev ? { ...prev, status: 'paused' } : null));
  };

  const handleResumeVoiceTeaching = () => {
    if (!isSpeechSynthesisSupported() || !voiceSession) return;
    window.speechSynthesis.resume();
    setVoiceSession((prev) => (prev ? { ...prev, status: 'playing' } : null));
  };

  const handleStepVoiceTeaching = (delta: -1 | 1) => {
    if (!voiceSession) return;
    const targetIndex = voiceSession.segmentIndex + delta;
    if (targetIndex < 0 || targetIndex >= voiceSession.segments.length) return;
    speakVoiceSegment(
      voiceSession.questionId,
      voiceSession.questionNumber,
      voiceSession.segments,
      targetIndex,
      voiceSession.voiceLanguage,
      speechRate,
    );
  };

  const handleChangeSpeechRate = (newRate: number) => {
    setSpeechRate(newRate);
    if (voiceSession) {
      speakVoiceSegment(
        voiceSession.questionId,
        voiceSession.questionNumber,
        voiceSession.segments,
        voiceSession.segmentIndex,
        voiceSession.voiceLanguage,
        newRate,
      );
    }
  };

  const handleChangeVoiceLanguage = (nextLang: VoiceLanguage) => {
    setVoiceLanguage(nextLang);
    if (voiceSession) {
      const activeItem = solveStates.find((s) => s.id === voiceSession.questionId);
      if (activeItem?.solution) {
        void handlePlayFromStep(activeItem, voiceSession.stepIndex, {
          voiceLanguage: nextLang,
        });
      }
    }
  };

  const handleChangeVoiceSelection = (nextURI: string) => {
    if (voiceLanguage === 'hi') {
      setSelectedHindiVoiceURI(nextURI);
    } else {
      setSelectedEnglishVoiceURI(nextURI);
    }
    if (voiceSession) {
      speakVoiceSegment(
        voiceSession.questionId,
        voiceSession.questionNumber,
        voiceSession.segments,
        voiceSession.segmentIndex,
        voiceSession.voiceLanguage,
        speechRate,
        nextURI,
      );
    }
  };

  const discardAllImagesFromMemory = () => {
    setUploadedImages((prev) => {
      prev.forEach((img) => URL.revokeObjectURL(img.previewUrl));
      return [];
    });
    setCropSession(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleSelectedFiles = (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;

    setInputNotice(null);
    setStage1Error(null);

    const remainingSlots = MAX_IMAGES - uploadedImages.length;
    if (remainingSlots <= 0) {
      setInputNotice(`You can upload up to ${MAX_IMAGES} images at a time.`);
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }

    const rawFiles = Array.from(fileList);
    if (rawFiles.length > remainingSlots) {
      setInputNotice(`You can upload up to ${MAX_IMAGES} images at a time.`);
    }

    const candidates = rawFiles.slice(0, remainingSlots);
    const validFiles: File[] = [];

    for (const file of candidates) {
      const mimeType = resolveMimeType(file);
      if (!mimeType) {
        setInputNotice('Please upload a JPG, PNG, WEBP or HEIC image.');
        if (fileInputRef.current) fileInputRef.current.value = '';
        return;
      }
      if (file.size > MAX_IMAGE_BYTES) {
        setInputNotice('This image is too large. Please choose a smaller photo.');
        if (fileInputRef.current) fileInputRef.current.value = '';
        return;
      }
      validFiles.push(file);
    }

    if (fileInputRef.current) fileInputRef.current.value = '';
    if (validFiles.length === 0) return;

    const [firstFile, ...restFiles] = validFiles;
    setCropSession({
      mode: 'add',
      file: firstFile,
      queueIndex: 1,
      queueTotal: validFiles.length,
      remainingFiles: restFiles,
    });
  };

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    handleSelectedFiles(e.target.files);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    if (!isBusyStage1) {
      handleSelectedFiles(e.dataTransfer.files);
    }
  };

  const advanceCropQueue = (currentSession: CropSession) => {
    if (currentSession.remainingFiles.length > 0) {
      const [nextFile, ...rest] = currentSession.remainingFiles;
      setCropSession({
        mode: 'add',
        file: nextFile,
        queueIndex: currentSession.queueIndex + 1,
        queueTotal: currentSession.queueTotal,
        remainingFiles: rest,
      });
    } else {
      setCropSession(null);
    }
  };

  const handleCropComplete = (result: { blob: Blob; previewUrl: string; mimeType: string }) => {
    if (!cropSession) return;

    if (cropSession.mode === 'recrop' && cropSession.targetId) {
      setUploadedImages((prev) =>
        prev.map((item) => {
          if (item.id !== cropSession.targetId) return item;
          URL.revokeObjectURL(item.previewUrl);
          return {
            ...item,
            croppedBlob: result.blob,
            previewUrl: result.previewUrl,
            mimeType: result.mimeType,
            sizeLabel: formatFileSize(result.blob.size),
          };
        }),
      );
      setCropSession(null);
      return;
    }

    const newItem: CroppedImageItem = {
      id: makeId(),
      name: cropSession.file.name,
      originalFile: cropSession.file,
      croppedBlob: result.blob,
      previewUrl: result.previewUrl,
      mimeType: result.mimeType,
      originalSizeLabel: formatFileSize(cropSession.file.size),
      sizeLabel: formatFileSize(result.blob.size),
    };
    setUploadedImages((prev) => [...prev, newItem]);
    advanceCropQueue(cropSession);
  };

  const handleCropCancel = () => {
    if (!cropSession) return;
    if (cropSession.mode === 'recrop') {
      setCropSession(null);
      return;
    }
    advanceCropQueue(cropSession);
  };

  const handleRemoveImage = (id: string) => {
    setUploadedImages((prev) => {
      const target = prev.find((i) => i.id === id);
      if (target) {
        URL.revokeObjectURL(target.previewUrl);
      }
      return prev.filter((i) => i.id !== id);
    });
    setInputNotice(null);
  };

  const handleRecropImage = (item: CroppedImageItem) => {
    setCropSession({
      mode: 'recrop',
      targetId: item.id,
      file: item.originalFile,
      queueIndex: 1,
      queueTotal: 1,
      remainingFiles: [],
    });
  };

  const startSolvingQuestions = async (
    questionsToSolve: ReviewQuestionItem[],
    guide: string,
    examples: string[],
  ) => {
    stopVoiceTeaching();
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    setStage('solutions');
    setCopiedAll(false);
    setWordError(null);

    const total = questionsToSolve.length;
    setSolvingProgress(total > 0 ? { current: 1, total } : null);

    const initialStates: QuestionSolveState[] = questionsToSolve.map((q) => ({
      id: q.id,
      number: q.number,
      questionText: q.text,
      status: 'pending',
    }));
    setSolveStates(initialStates);

    const CONCURRENCY = 3;
    let nextIndex = 0;
    let completedCount = 0;

    const worker = async () => {
      while (!controller.signal.aborted) {
        const currentIndex = nextIndex;
        if (currentIndex >= total) return;
        nextIndex++;

        const q = questionsToSolve[currentIndex];

        setSolveStates((prev) =>
          prev.map((item) => (item.id === q.id ? { ...item, status: 'solving' } : item)),
        );

        try {
          const result = await solveExerciseQuestion(
            {
              questionNumber: q.number,
              questionText: q.text,
              methodGuide: guide,
              examples,
            },
            controller.signal,
          );

          if (controller.signal.aborted) return;

          setSolveStates((prev) =>
            prev.map((item) =>
              item.id === q.id ? { ...item, status: 'done', solution: result } : item,
            ),
          );
        } catch (err) {
          if (
            controller.signal.aborted ||
            (err instanceof DOMException && err.name === 'AbortError')
          ) {
            return;
          }
          const isOffline =
            err instanceof FriendlyRequestError && err.kind === 'OFFLINE';

          setSolveStates((prev) =>
            prev.map((item) =>
              item.id === q.id
                ? {
                    ...item,
                    status: 'error',
                    isOfflineError: isOffline,
                    errorMessage: isOffline
                      ? 'You seem to be offline. Please check your connection.'
                      : 'Something went wrong. Please try again in a moment.',
                  }
                : item,
            ),
          );
        } finally {
          if (!controller.signal.aborted) {
            completedCount++;
            if (completedCount < total) {
              setSolvingProgress({
                current: Math.min(completedCount + 1, total),
                total,
              });
            }
          }
        }
      }
    };

    const workerCount = Math.min(CONCURRENCY, total);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    if (!controller.signal.aborted) {
      setSolvingProgress(null);
    }
  };

  const handleRetrySingleQuestion = async (qId: string) => {
    const target = solveStates.find((s) => s.id === qId);
    if (!target || target.status === 'solving') return;

    if (voiceSession?.questionId === qId) {
      stopVoiceTeaching();
    }

    const controller = new AbortController();
    abortControllerRef.current = controller;

    setSolveStates((prev) =>
      prev.map((item) =>
        item.id === qId
          ? {
              ...item,
              status: 'solving',
              errorMessage: undefined,
              isOfflineError: false,
              cachedHindiNarration: undefined,
              cachedEnglishNarration: undefined,
            }
          : item,
      ),
    );

    try {
      const result = await solveExerciseQuestion(
        {
          questionNumber: target.number,
          questionText: target.questionText,
          methodGuide,
          examples: workedExamples,
        },
        controller.signal,
      );

      setSolveStates((prev) =>
        prev.map((item) =>
          item.id === qId ? { ...item, status: 'done', solution: result } : item,
        ),
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return;
      }
      const isOffline =
        err instanceof FriendlyRequestError && err.kind === 'OFFLINE';

      setSolveStates((prev) =>
        prev.map((item) =>
          item.id === qId
            ? {
                ...item,
                status: 'error',
                isOfflineError: isOffline,
                errorMessage: isOffline
                  ? 'You seem to be offline. Please check your connection.'
                  : 'Something went wrong. Please try again in a moment.',
              }
            : item,
        ),
      );
    }
  };

  const handlePrimaryStage1Action = async () => {
    if (extractStatusText) return;

    setInputNotice(null);
    setStage1Error(null);

    const hasImages = uploadedImages.length > 0;
    const trimmedTyped = typedProblem.trim();

    if (!hasImages && !trimmedTyped) {
      setInputNotice('Please type a problem or upload an image first.');
      return;
    }

    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      const extractedSegments: string[] = [];

      if (hasImages) {
        for (let i = 0; i < uploadedImages.length; i++) {
          const imgItem = uploadedImages[i];
          setExtractStatusText(
            uploadedImages.length > 1
              ? `Reading page ${i + 1} of ${uploadedImages.length}...`
              : 'Preparing your solution...',
          );

          const base64 = await blobToBase64(imgItem.croppedBlob);
          const ocrResult = await extractPageText(base64, imgItem.mimeType, controller.signal);

          if (ocrResult.isMathsPage && ocrResult.extractedText.trim()) {
            extractedSegments.push(ocrResult.extractedText.trim());
          }
        }

        // Immediately discard all original & cropped images from memory after extraction
        discardAllImagesFromMemory();

        if (extractedSegments.length === 0 && !trimmedTyped) {
          setExtractStatusText(null);
          setInputNotice(
            'No maths problem was found in the image. Please upload a clearer photo.',
          );
          return;
        }
      }

      const combinedText = [trimmedTyped, ...extractedSegments].filter(Boolean).join('\n\n');

      setExtractStatusText('Preparing your solution...');
      const analysis = await analyzePageContent(combinedText, controller.signal);
      setExtractStatusText(null);

      if (!analysis.isMathsContent) {
        setInputNotice('I can only help with maths problems.');
        return;
      }

      if (analysis.questions.length === 0) {
        setInputNotice(
          hasImages
            ? 'No exercise questions were found. Please upload a clearer photo or crop the exercise.'
            : 'I can only help with maths problems.',
        );
        return;
      }

      const mappedQuestions: ReviewQuestionItem[] = analysis.questions.map((q, idx) => ({
        id: makeId(),
        number: q.number || String(idx + 1),
        text: q.text,
        selected: true,
      }));

      setDetectedPageLanguage(analysis.detectedLanguage);
      setMethodSummary(analysis.methodSummary);
      setMethodGuide(analysis.methodGuide);
      setWorkedExamples(analysis.examples);
      setReviewQuestions(mappedQuestions);

      // Fast direct path when user only typed a single question with no worked examples
      if (
        !hasImages &&
        analysis.examples.length === 0 &&
        mappedQuestions.length === 1
      ) {
        setCameFromDirectText(true);
        await startSolvingQuestions(mappedQuestions, '', []);
        return;
      }

      setCameFromDirectText(false);
      setStage('review');
    } catch (err) {
      setExtractStatusText(null);
      if (err instanceof DOMException && err.name === 'AbortError') {
        return;
      }

      const isOffline =
        err instanceof FriendlyRequestError && err.kind === 'OFFLINE';

      setStage1Error({
        message: isOffline
          ? 'You seem to be offline. Please check your connection.'
          : 'Something went wrong. Please try again in a moment.',
        isOffline,
        action: hasImages ? 'extract_and_analyze' : 'solve_single',
      });
    }
  };

  const handleSolveSelectedFromReview = async () => {
    const selected = reviewQuestions.filter((q) => q.selected && q.text.trim().length > 0);
    if (selected.length === 0 || selected.length > MAX_SOLVE_QUESTIONS) return;
    setCameFromDirectText(false);
    await startSolvingQuestions(selected, methodGuide, workedExamples);
  };

  const handleClearAll = () => {
    stopVoiceTeaching();
    abortControllerRef.current?.abort();
    discardAllImagesFromMemory();
    setTypedProblem('');
    setInputNotice(null);
    setExtractStatusText(null);
    setStage1Error(null);
    setDetectedPageLanguage('en');
    setMethodSummary('');
    setMethodGuide('');
    setWorkedExamples([]);
    setReviewQuestions([]);
    setSolveStates([]);
    setSolvingProgress(null);
    setCopiedAll(false);
    setWordError(null);
    setCameFromDirectText(false);
    setStage('upload');
  };

  const solvedItemsForExport: ExportQuestionItem[] = solveStates
    .filter(
      (s): s is QuestionSolveState & { solution: SolveQuestionResponse } =>
        s.status === 'done' && Boolean(s.solution) && Boolean(s.solution?.isMathsProblem),
    )
    .map((s) => ({
      number: s.solution.number || s.number,
      questionText: s.questionText,
      solution: s.solution,
    }));

  const handleCopyAll = async () => {
    if (solvedItemsForExport.length === 0) return;
    try {
      await navigator.clipboard.writeText(
        formatAllSolutionsForCopy(methodSummary, solvedItemsForExport),
      );
      setCopiedAll(true);
      setTimeout(() => setCopiedAll(false), 2000);
    } catch {
      // Ignore clipboard failure silently
    }
  };

  const handleDownloadWord = async () => {
    if (solvedItemsForExport.length === 0 || downloadingWord) return;
    setDownloadingWord(true);
    setWordError(null);
    try {
      await downloadSolutionsAsWord({
        methodSummary,
        items: solvedItemsForExport,
      });
    } catch (err) {
      console.error('[Maths Helper] Word generation failed:', err);
      setWordError('Could not create the file. Please try again.');
    } finally {
      setDownloadingWord(false);
    }
  };

  const isBusyStage1 = Boolean(extractStatusText);
  const selectedReviewCount = reviewQuestions.filter(
    (q) => q.selected && q.text.trim().length > 0,
  ).length;
  const tooManySelected = selectedReviewCount > MAX_SOLVE_QUESTIONS;

  const hasAnyResettableState =
    stage !== 'upload' ||
    Boolean(typedProblem.trim()) ||
    uploadedImages.length > 0 ||
    Boolean(inputNotice) ||
    Boolean(stage1Error);

  const detectedStage1Lang = detectQuestionLanguage(typedProblem);
  const detectedReviewLang: ExplanationLanguage = reviewQuestions.some(
    (q) => q.selected && detectQuestionLanguage(q.text) === 'ur',
  )
    ? 'ur'
    : detectedPageLanguage;

  const englishVoices = getEnglishVoices(availableVoices);
  const hindiVoices = getHindiVoices(availableVoices);
  const activeVoicePool = voiceLanguage === 'hi' ? hindiVoices : englishVoices;
  const activeSelectedVoiceURI =
    voiceLanguage === 'hi' ? selectedHindiVoiceURI : selectedEnglishVoiceURI;
  const voicePreviewResolution = resolveVoiceForSelection(
    availableVoices,
    voiceLanguage,
    activeSelectedVoiceURI,
  );
  const showHindiMissingDeviceNote =
    voiceLanguage === 'hi' && availableVoices.length > 0 && hindiVoices.length === 0;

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

          {hasAnyResettableState && (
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
        {/* Clean 3-Stage Stepper */}
        <nav aria-label="Workflow steps" className="flex flex-wrap items-center gap-2 text-sm">
          <span
            className={
              stage === 'upload'
                ? 'font-semibold text-teal-700'
                : 'text-slate-500'
            }
          >
            1. Upload &amp; Crop
          </span>
          <span className="text-slate-300" aria-hidden="true">
            /
          </span>
          <span
            className={
              stage === 'review'
                ? 'font-semibold text-teal-700'
                : 'text-slate-500'
            }
          >
            2. Review Method &amp; Questions
          </span>
          <span className="text-slate-300" aria-hidden="true">
            /
          </span>
          <span
            className={
              stage === 'solutions'
                ? 'font-semibold text-teal-700'
                : 'text-slate-500'
            }
          >
            3. Solutions
          </span>
        </nav>

        {/* STAGE 1: UPLOAD & CROP */}
        {stage === 'upload' && (
          <>
            <section className="space-y-1.5">
              <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 text-balance">
                Learn the book&apos;s method &amp; solve step by step
              </h1>
              <p className="text-slate-600 text-base leading-relaxed">
                Upload photos of worked examples and exercise pages (up to 3 images), or type any maths question below.
              </p>
            </section>

            <section
              aria-label="Maths problem input"
              className="bg-white border border-slate-200 rounded-2xl p-5 sm:p-6 shadow-xs space-y-5"
            >
              <div className="space-y-2">
                <label
                  htmlFor="maths-problem-input"
                  className="block font-display font-semibold text-base text-slate-900"
                >
                  Type a Maths Problem (Optional if uploading photos)
                </label>
                <textarea
                  id="maths-problem-input"
                  value={typedProblem}
                  onChange={(e) => {
                    setTypedProblem(e.target.value);
                    if (inputNotice) setInputNotice(null);
                  }}
                  placeholder="Type a question here (for example: 3/4 + 2/5, 2x + 5 = 17, or paste exercise questions)"
                  rows={4}
                  disabled={isBusyStage1}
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
                      disabled={isBusyStage1}
                      onClick={() => {
                        setTypedProblem(example);
                        setInputNotice(null);
                        setStage1Error(null);
                      }}
                      className="text-left text-sm text-slate-700 bg-slate-100 hover:bg-teal-50 hover:text-teal-800 border border-slate-200/80 hover:border-teal-200 rounded-lg px-3 py-2 transition-colors cursor-pointer disabled:opacity-50"
                    >
                      {example}
                    </button>
                  ))}
                </div>
              </div>

              {/* Multi-Image Upload Section */}
              <div className="pt-2 border-t border-slate-100 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <p className="font-display font-semibold text-sm text-slate-900">
                    Upload Textbook or Worksheet Photos
                  </p>
                  <span className="text-xs text-slate-500 font-mono-nums">
                    {uploadedImages.length} / {MAX_IMAGES} images
                  </span>
                </div>

                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  accept="image/jpeg,image/png,image/webp,image/heic,image/heif,.heic,.heif"
                  onChange={handleFileChange}
                  className="sr-only"
                  id="maths-image-upload"
                  disabled={isBusyStage1 || uploadedImages.length >= MAX_IMAGES}
                />

                {uploadedImages.length < MAX_IMAGES && (
                  <div
                    onDragOver={(e) => {
                      e.preventDefault();
                      if (!isBusyStage1) setIsDragging(true);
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
                          Upload example &amp; exercise pages (up to 3)
                        </p>
                        <p className="text-xs text-slate-500">
                          JPG, PNG, WEBP or HEIC · Up to 20 MB · Auto-resized &amp; cropped
                        </p>
                      </div>
                    </div>

                    <button
                      type="button"
                      disabled={isBusyStage1}
                      onClick={() => fileInputRef.current?.click()}
                      className="w-full sm:w-auto min-h-[44px] px-4 py-2 text-sm font-medium text-teal-700 bg-white border border-teal-200 hover:bg-teal-50 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                    >
                      Choose Image{uploadedImages.length > 0 ? 's' : ''}
                    </button>
                  </div>
                )}

                {/* Cropped Image Previews with Re-crop & Remove */}
                {uploadedImages.length > 0 && (
                  <ul className="space-y-2.5">
                    {uploadedImages.map((item, idx) => (
                      <li
                        key={item.id}
                        className="rounded-xl border border-slate-200 bg-slate-50 p-3 flex flex-wrap items-center justify-between gap-3"
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <img
                            src={item.previewUrl}
                            alt={`Cropped page ${idx + 1} preview`}
                            className="w-16 h-16 rounded-lg object-cover border border-slate-200 bg-white shrink-0"
                          />
                          <div className="min-w-0">
                            <p className="text-sm font-medium text-slate-900 truncate max-w-[180px] sm:max-w-[260px]">
                              Page {idx + 1}: {item.name}
                            </p>
                            <p className="text-xs text-teal-700 font-mono-nums">
                              Image optimized automatically · {item.originalSizeLabel} → {item.sizeLabel}
                            </p>
                          </div>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            disabled={isBusyStage1}
                            onClick={() => handleRecropImage(item)}
                            className="min-h-[40px] inline-flex items-center gap-1.5 px-3 py-2 text-sm font-medium text-teal-700 bg-white border border-teal-200 hover:bg-teal-50 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                          >
                            <CropIcon className="w-4 h-4" aria-hidden="true" />
                            <span>Re-crop</span>
                          </button>
                          <button
                            type="button"
                            disabled={isBusyStage1}
                            onClick={() => handleRemoveImage(item.id)}
                            className="min-h-[40px] inline-flex items-center gap-1.5 px-3 py-2 text-sm font-medium text-slate-600 hover:text-red-700 hover:bg-red-50 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                          >
                            <Trash2 className="w-4 h-4" aria-hidden="true" />
                            <span>Remove</span>
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {/* Validation Notice */}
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
              <div className="space-y-2.5 pt-1">
                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
                  <button
                    type="button"
                    disabled={isBusyStage1}
                    onClick={handlePrimaryStage1Action}
                    className="flex-1 min-h-[48px] inline-flex items-center justify-center gap-2 rounded-xl bg-teal-600 hover:bg-teal-700 active:bg-teal-800 text-white font-display font-semibold text-base px-6 py-3 transition-colors whitespace-nowrap cursor-pointer disabled:opacity-70 disabled:cursor-not-allowed"
                  >
                    {isBusyStage1 ? (
                      <>
                        <Loader2 className="w-5 h-5 animate-spin" aria-hidden="true" />
                        <span>{extractStatusText}</span>
                      </>
                    ) : (
                      <>
                        <Sparkles className="w-5 h-5" aria-hidden="true" />
                        <span>
                          {uploadedImages.length > 0 ? 'Extract & Review' : 'Solve'}
                        </span>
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

                <p className="text-xs text-slate-500">
                  Solution language:{' '}
                  <span className="font-medium text-slate-700">
                    {detectedStage1Lang === 'ur' ? 'Urdu' : 'English'} (auto)
                  </span>
                </p>
              </div>
            </section>

            {/* Stage 1 Friendly Error */}
            {!isBusyStage1 && stage1Error && (
              <section
                role="alert"
                className="bg-white border border-red-200 rounded-2xl p-6 shadow-xs flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4"
              >
                <div className="flex items-start gap-3">
                  {stage1Error.isOffline ? (
                    <WifiOff className="w-6 h-6 text-red-600 shrink-0 mt-0.5" aria-hidden="true" />
                  ) : (
                    <AlertCircle className="w-6 h-6 text-red-600 shrink-0 mt-0.5" aria-hidden="true" />
                  )}
                  <div className="space-y-1">
                    <p className="font-display font-semibold text-base text-slate-900">
                      {stage1Error.message}
                    </p>
                    <p className="text-sm text-slate-600">
                      Your input is still saved above.
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={handlePrimaryStage1Action}
                  className="min-h-[44px] px-5 py-2.5 rounded-xl bg-teal-600 hover:bg-teal-700 text-white font-medium text-sm transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Try Again
                </button>
              </section>
            )}
          </>
        )}

        {/* STAGE 2: REVIEW METHOD & EXERCISE QUESTIONS */}
        {stage === 'review' && (
          <section className="space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900">
                  Review method &amp; questions
                </h1>
                <p className="text-slate-600 text-sm sm:text-base mt-1">
                  Check the method learned from your pages and choose which questions to solve.
                </p>
              </div>

              <button
                type="button"
                onClick={() => setStage('upload')}
                className="min-h-[42px] inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-xl transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <ArrowLeft className="w-4 h-4" aria-hidden="true" />
                <span>Back</span>
              </button>
            </div>

            {/* Method Learned Card */}
            <div className="bg-white border border-slate-200 rounded-2xl p-5 sm:p-6 shadow-xs space-y-3">
              <div className="flex items-center gap-2.5">
                <BookOpen className="w-5 h-5 text-teal-600 shrink-0" aria-hidden="true" />
                <h2 className="font-display font-bold text-lg text-slate-900">
                  Method learned from the page
                </h2>
              </div>

              {methodSummary ? (
                <div className="space-y-3">
                  <p
                    dir={containsUrduText(methodSummary) ? 'rtl' : 'ltr'}
                    className={
                      containsUrduText(methodSummary)
                        ? 'font-urdu bidi-plaintext text-right text-slate-800'
                        : 'text-base text-slate-700 leading-relaxed'
                    }
                  >
                    {methodSummary}
                  </p>
                  {workedExamples.length > 0 && (
                    <p className="text-xs text-teal-700 font-medium">
                      Based on {workedExamples.length} worked{' '}
                      {workedExamples.length === 1 ? 'example' : 'examples'} found on the page
                    </p>
                  )}
                </div>
              ) : (
                <p className="text-sm sm:text-base text-slate-600">
                  No worked example found, so the standard method will be used.
                </p>
              )}
            </div>

            {/* Exercise Questions List Card */}
            <div className="bg-white border border-slate-200 rounded-2xl p-5 sm:p-6 shadow-xs space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-100">
                <div>
                  <h2 className="font-display font-bold text-lg text-slate-900">
                    Exercise questions
                  </h2>
                  <p className="text-xs text-slate-500 font-mono-nums mt-0.5">
                    {selectedReviewCount} of {reviewQuestions.length} selected (max {MAX_SOLVE_QUESTIONS})
                  </p>
                </div>

                <button
                  type="button"
                  onClick={() => {
                    setReviewQuestions((prev) => [
                      ...prev,
                      {
                        id: makeId(),
                        number: String(prev.length + 1),
                        text: '',
                        selected: true,
                      },
                    ]);
                  }}
                  className="min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-teal-700 bg-teal-50 hover:bg-teal-100 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Plus className="w-4 h-4" aria-hidden="true" />
                  <span>Add question</span>
                </button>
              </div>

              <ul className="divide-y divide-slate-100">
                {reviewQuestions.map((q) => (
                  <li key={q.id} className="py-4 first:pt-1 last:pb-1 flex items-start gap-3">
                    <input
                      type="checkbox"
                      checked={q.selected}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setReviewQuestions((prev) =>
                          prev.map((item) =>
                            item.id === q.id ? { ...item, selected: checked } : item,
                          ),
                        );
                      }}
                      aria-label={`Select question ${q.number}`}
                      className="mt-2.5 w-5 h-5 rounded border-slate-300 text-teal-600 focus:ring-teal-600 cursor-pointer shrink-0"
                    />

                    <div className="flex-1 min-w-0 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-medium text-slate-500">Question</span>
                          <input
                            type="text"
                            value={q.number}
                            onChange={(e) => {
                              const val = e.target.value;
                              setReviewQuestions((prev) =>
                                prev.map((item) =>
                                  item.id === q.id ? { ...item, number: val } : item,
                                ),
                              );
                            }}
                            aria-label="Question number"
                            className="w-20 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-sm font-mono-nums font-medium text-slate-900 focus:bg-white focus:border-teal-600 focus:outline-none"
                          />
                        </div>

                        {reviewQuestions.length > 1 && (
                          <button
                            type="button"
                            onClick={() =>
                              setReviewQuestions((prev) =>
                                prev.filter((item) => item.id !== q.id),
                              )
                            }
                            aria-label={`Delete question ${q.number}`}
                            className="p-1.5 text-slate-400 hover:text-red-600 rounded-lg hover:bg-red-50 transition-colors cursor-pointer"
                          >
                            <Trash2 className="w-4 h-4" aria-hidden="true" />
                          </button>
                        )}
                      </div>

                      <textarea
                        value={q.text}
                        dir={containsUrduText(q.text) ? 'rtl' : 'ltr'}
                        onChange={(e) => {
                          const val = e.target.value;
                          setReviewQuestions((prev) =>
                            prev.map((item) =>
                              item.id === q.id ? { ...item, text: val } : item,
                            ),
                          );
                        }}
                        placeholder="Enter maths question..."
                        rows={2}
                        className={`w-full rounded-xl border border-slate-200 bg-slate-50/50 px-3.5 py-2.5 text-base text-slate-900 focus:bg-white focus:border-teal-600 focus:outline-none focus:ring-2 focus:ring-teal-600/20 resize-y ${
                          containsUrduText(q.text) ? 'font-urdu text-right' : ''
                        }`}
                      />
                    </div>
                  </li>
                ))}
              </ul>

              {tooManySelected && (
                <div
                  role="alert"
                  className="flex items-start gap-2.5 rounded-xl bg-amber-50 border border-amber-200 px-4 py-3 text-sm text-amber-900"
                >
                  <AlertCircle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" aria-hidden="true" />
                  <p>
                    You can solve up to {MAX_SOLVE_QUESTIONS} questions at once. Please uncheck{' '}
                    {selectedReviewCount - MAX_SOLVE_QUESTIONS} question
                    {selectedReviewCount - MAX_SOLVE_QUESTIONS === 1 ? '' : 's'}.
                  </p>
                </div>
              )}

              <div className="space-y-2.5">
                <button
                  type="button"
                  disabled={selectedReviewCount === 0 || tooManySelected}
                  onClick={handleSolveSelectedFromReview}
                  className="w-full min-h-[48px] inline-flex items-center justify-center gap-2 rounded-xl bg-teal-600 hover:bg-teal-700 text-white font-display font-semibold text-base px-6 py-3 transition-colors whitespace-nowrap cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Sparkles className="w-5 h-5" aria-hidden="true" />
                  <span>
                    Solve {selectedReviewCount}{' '}
                    {selectedReviewCount === 1 ? 'Question' : 'Questions'}
                  </span>
                </button>

                <p className="text-xs text-slate-500">
                  Solution language:{' '}
                  <span className="font-medium text-slate-700">
                    {detectedReviewLang === 'ur' ? 'Urdu' : 'English'} (auto)
                  </span>
                </p>
              </div>
            </div>
          </section>
        )}

        {/* STAGE 3: SOLUTIONS & WORD DOWNLOAD */}
        {stage === 'solutions' && (
          <section className="space-y-6">
            {/* Header + Navigation */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900">
                  Step-by-step solutions
                </h1>
                {solvingProgress ? (
                  <p className="text-teal-700 text-sm sm:text-base font-medium mt-1 flex items-center gap-2">
                    <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
                    <span>
                      Solving question {solvingProgress.current} of {solvingProgress.total}...
                    </span>
                  </p>
                ) : (
                  <p className="text-slate-600 text-sm sm:text-base mt-1">
                    {solvedItemsForExport.length} of {solveStates.length} solved
                  </p>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {!cameFromDirectText && reviewQuestions.length > 0 && (
                  <button
                    type="button"
                    disabled={Boolean(solvingProgress)}
                    onClick={() => {
                      stopVoiceTeaching();
                      setStage('review');
                    }}
                    className="min-h-[42px] inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-xl transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                  >
                    <ArrowLeft className="w-4 h-4" aria-hidden="true" />
                    <span>Review</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleClearAll}
                  className="min-h-[42px] inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-xl transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <RotateCcw className="w-4 h-4" aria-hidden="true" />
                  <span>New Problem</span>
                </button>
              </div>
            </div>

            {/* Voice Teaching Controls */}
            {isSpeechSynthesisSupported() &&
              (solvedItemsForExport.some(
                (item) => !item.solution.missingDiagramNote && item.solution.steps.length > 0,
              ) ||
                Boolean(voiceSession)) && (
                <div
                  aria-label="Voice teaching controls"
                  className={`bg-white border rounded-2xl p-4 shadow-xs space-y-3 ${
                    voiceSession ? 'border-teal-300' : 'border-slate-200'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-slate-900 whitespace-nowrap">
                        <Volume2 className="w-4 h-4 text-teal-700 shrink-0" aria-hidden="true" />
                        <span>Voice:</span>
                      </span>

                      <div
                        role="group"
                        aria-label="Voice language"
                        className="inline-flex items-center p-1 rounded-xl bg-slate-100 border border-slate-200/80 shrink-0"
                      >
                        <button
                          type="button"
                          aria-pressed={voiceLanguage === 'en'}
                          onClick={() => handleChangeVoiceLanguage('en')}
                          className={`px-3 py-1 min-h-[32px] text-xs sm:text-sm font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                            voiceLanguage === 'en'
                              ? 'bg-white text-slate-900 shadow-xs'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          English
                        </button>
                        <button
                          type="button"
                          aria-pressed={voiceLanguage === 'hi'}
                          onClick={() => handleChangeVoiceLanguage('hi')}
                          className={`px-3 py-1 min-h-[32px] text-xs sm:text-sm font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                            voiceLanguage === 'hi'
                              ? 'bg-white text-teal-800 shadow-xs'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          Hindi
                        </button>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 min-w-0 flex-1 sm:flex-initial justify-end">
                      <label htmlFor="voice-select" className="sr-only">
                        Select voice
                      </label>
                      <select
                        id="voice-select"
                        value={
                          activeVoicePool.length > 0
                            ? voicePreviewResolution.voice?.voiceURI || ''
                            : ''
                        }
                        disabled={activeVoicePool.length === 0}
                        onChange={(e) => handleChangeVoiceSelection(e.target.value)}
                        className="max-w-[230px] w-full sm:w-auto rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-800 focus:bg-white focus:border-teal-600 focus:outline-none disabled:opacity-60"
                      >
                        {activeVoicePool.length > 0 ? (
                          activeVoicePool.map((v) => (
                            <option key={v.voiceURI} value={v.voiceURI}>
                              {v.name} ({v.lang})
                            </option>
                          ))
                        ) : (
                          <option value="">
                            {voicePreviewResolution.voice
                              ? `Fallback: ${voicePreviewResolution.voice.name}`
                              : 'Default device voice'}
                          </option>
                        )}
                      </select>
                    </div>
                  </div>

                  {voiceSession && (
                    <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-100">
                      <span className="text-sm text-teal-800 font-medium truncate">
                        Question {voiceSession.questionNumber} ·{' '}
                        {voiceSession.segments[voiceSession.segmentIndex]?.label}
                      </span>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          disabled={voiceSession.segmentIndex <= 0}
                          onClick={() => handleStepVoiceTeaching(-1)}
                          aria-label="Previous step"
                          className="min-h-[36px] inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          <SkipBack className="w-3.5 h-3.5" aria-hidden="true" />
                          <span>Previous</span>
                        </button>

                        {voiceSession.status === 'playing' ? (
                          <button
                            type="button"
                            onClick={handlePauseVoiceTeaching}
                            aria-label="Pause voice teaching"
                            className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-teal-600 hover:bg-teal-700 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                          >
                            <Pause className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>Pause</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={handleResumeVoiceTeaching}
                            aria-label="Resume voice teaching"
                            className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-teal-600 hover:bg-teal-700 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                          >
                            <Play className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>Resume</span>
                          </button>
                        )}

                        <button
                          type="button"
                          disabled={
                            voiceSession.segmentIndex >= voiceSession.segments.length - 1
                          }
                          onClick={() => handleStepVoiceTeaching(1)}
                          aria-label="Next step"
                          className="min-h-[36px] inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          <span>Next</span>
                          <SkipForward className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>

                        <button
                          type="button"
                          onClick={stopVoiceTeaching}
                          aria-label="Stop voice teaching"
                          className="min-h-[36px] inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-red-50 hover:text-red-700 hover:border-red-200 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          <Square className="w-3 h-3" aria-hidden="true" />
                          <span>Stop</span>
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100">
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-medium text-slate-500 mr-1">Speed:</span>
                      {VOICE_SPEED_OPTIONS.map((rate) => (
                        <button
                          key={rate}
                          type="button"
                          onClick={() => handleChangeSpeechRate(rate)}
                          className={`px-2.5 py-1 text-xs font-mono-nums font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                            speechRate === rate
                              ? 'bg-teal-600 text-white'
                              : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                          }`}
                        >
                          {rate}x
                        </button>
                      ))}
                    </div>

                    {(showHindiMissingDeviceNote || voiceSession?.hindiFallbackNote) && (
                      <p className="text-xs text-amber-800">
                        Hindi voice is not available on this device.
                      </p>
                    )}
                  </div>
                </div>
              )}

            {/* Each Question Solution Card */}
            <div className="space-y-5">
              {solveStates.map((item) => {
                const isVoiceActiveForCard = voiceSession?.questionId === item.id;
                const isPreparingVoiceForCard = preparingVoiceQuestionId === item.id;
                const questionIsUrdu = containsUrduText(item.questionText);
                const canListen =
                  isSpeechSynthesisSupported() &&
                  item.status === 'done' &&
                  Boolean(item.solution?.isMathsProblem) &&
                  !item.solution?.missingDiagramNote &&
                  (item.solution?.steps.length ?? 0) > 0;

                return (
                  <article
                    key={item.id}
                    className="bg-white border border-slate-200 rounded-2xl p-5 sm:p-6 shadow-xs space-y-5"
                  >
                    {/* Question Header */}
                    <div className="pb-3 border-b border-slate-100 space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-mono-nums text-xs font-semibold text-teal-700">
                          Question {item.number}
                        </span>

                        <div className="flex flex-wrap items-center gap-2">
                          {item.status === 'solving' && (
                            <span className="inline-flex items-center gap-1.5 text-xs text-slate-500">
                              <Loader2
                                className="w-3.5 h-3.5 animate-spin text-teal-600"
                                aria-hidden="true"
                              />
                              <span>Preparing your solution...</span>
                            </span>
                          )}
                          {item.status === 'pending' && (
                            <span className="text-xs text-slate-400">Waiting...</span>
                          )}

                          {canListen && (
                            <button
                              type="button"
                              disabled={isPreparingVoiceForCard}
                              onClick={() => {
                                if (isVoiceActiveForCard) {
                                  stopVoiceTeaching();
                                } else {
                                  void handlePlayFromStep(item, 0);
                                }
                              }}
                              className={`min-h-[34px] inline-flex items-center gap-1.5 px-3 py-1 text-xs font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60 ${
                                isVoiceActiveForCard
                                  ? 'bg-teal-600 text-white hover:bg-teal-700'
                                  : 'bg-slate-100 text-slate-700 hover:bg-teal-50 hover:text-teal-800'
                              }`}
                            >
                              {isPreparingVoiceForCard ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                              ) : (
                                <Volume2 className="w-3.5 h-3.5" aria-hidden="true" />
                              )}
                              <span>
                                {isPreparingVoiceForCard
                                  ? 'Preparing voice...'
                                  : isVoiceActiveForCard
                                    ? 'Stop Voice'
                                    : 'Listen to Solution'}
                              </span>
                            </button>
                          )}
                        </div>
                      </div>
                      {questionIsUrdu ? (
                        <p
                          dir="rtl"
                          className="font-urdu bidi-plaintext text-right font-medium text-slate-900"
                        >
                          <MathText text={item.questionText} dir="rtl" />
                        </p>
                      ) : (
                        <p
                          dir="ltr"
                          className="ltr-isolate text-base sm:text-lg font-medium text-slate-900 leading-relaxed"
                        >
                          <MathText text={item.questionText} dir="ltr" />
                        </p>
                      )}
                    </div>

                    {/* Error on this question only */}
                    {item.status === 'error' && (
                      <div
                        role="alert"
                        className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 rounded-xl bg-red-50 border border-red-200 p-4"
                      >
                        <div className="flex items-start gap-2.5">
                          {item.isOfflineError ? (
                            <WifiOff
                              className="w-5 h-5 text-red-600 shrink-0 mt-0.5"
                              aria-hidden="true"
                            />
                          ) : (
                            <AlertCircle
                              className="w-5 h-5 text-red-600 shrink-0 mt-0.5"
                              aria-hidden="true"
                            />
                          )}
                          <p className="text-sm font-medium text-red-900">
                            {item.errorMessage}
                          </p>
                        </div>

                        <button
                          type="button"
                          onClick={() => handleRetrySingleQuestion(item.id)}
                          className="min-h-[40px] px-4 py-2 rounded-lg bg-teal-600 hover:bg-teal-700 text-white text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          Retry this question
                        </button>
                      </div>
                    )}

                    {/* Solved Content */}
                    {item.status === 'done' && item.solution && (
                      <>
                        {!item.solution.isMathsProblem ? (
                          <div className="flex items-start gap-2.5 text-slate-700">
                            <AlertCircle
                              className="w-5 h-5 text-teal-600 shrink-0 mt-0.5"
                              aria-hidden="true"
                            />
                            <p className="text-base font-medium text-slate-900">
                              I can only help with maths problems.
                            </p>
                          </div>
                        ) : item.solution.missingDiagramNote ? (
                          <div className="space-y-3">
                            {item.solution.methodUsed &&
                              (containsUrduText(item.solution.methodUsed) ? (
                                <p
                                  dir="rtl"
                                  className="font-urdu bidi-plaintext text-right text-sm text-teal-800 font-medium"
                                >
                                  <MathText text={item.solution.methodUsed} dir="rtl" />
                                </p>
                              ) : (
                                <p className="text-sm text-teal-800 font-medium">
                                  Method used: {item.solution.methodUsed}
                                </p>
                              ))}
                            <div className="rounded-xl bg-amber-50 border border-amber-200 p-4 flex items-start gap-2.5 text-sm sm:text-base text-amber-950">
                              <AlertCircle
                                className="w-5 h-5 text-amber-600 shrink-0 mt-0.5"
                                aria-hidden="true"
                              />
                              <p
                                dir={
                                  containsUrduText(item.solution.missingDiagramNote)
                                    ? 'rtl'
                                    : 'ltr'
                                }
                                className={
                                  containsUrduText(item.solution.missingDiagramNote)
                                    ? 'font-urdu bidi-plaintext text-right flex-1'
                                    : 'leading-relaxed'
                                }
                              >
                                {item.solution.missingDiagramNote}
                              </p>
                            </div>
                          </div>
                        ) : (
                          <div className="space-y-5">
                            {item.solution.methodUsed &&
                              (containsUrduText(item.solution.methodUsed) ? (
                                <p
                                  dir="rtl"
                                  className="font-urdu bidi-plaintext text-right text-sm text-teal-800 font-medium"
                                >
                                  <MathText text={item.solution.methodUsed} dir="rtl" />
                                </p>
                              ) : (
                                <p className="text-sm text-teal-800 font-medium">
                                  Method used: {item.solution.methodUsed}
                                </p>
                              ))}

                            <ol className="divide-y divide-slate-100">
                              {item.solution.steps.map((step, sIdx) => {
                                const isStepSpeaking =
                                  isVoiceActiveForCard && voiceSession?.stepIndex === sIdx;
                                const stepTitleIsUrdu = containsUrduText(step.title);
                                const stepExpIsUrdu = containsUrduText(step.explanation);

                                return (
                                  <li
                                    key={sIdx}
                                    className={`py-4 first:pt-0 last:pb-0 space-y-2 transition-colors ${
                                      isStepSpeaking
                                        ? 'bg-teal-50/70 ring-2 ring-teal-500/80 rounded-xl px-3.5 py-3.5 my-1'
                                        : ''
                                    }`}
                                  >
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                      <div className="flex items-baseline gap-2 min-w-0 flex-1">
                                        <span className="font-mono-nums text-xs font-semibold text-teal-700 shrink-0">
                                          Step {sIdx + 1}
                                        </span>
                                        <span className="text-slate-300" aria-hidden="true">
                                          ·
                                        </span>
                                        {stepTitleIsUrdu ? (
                                          <h3
                                            dir="rtl"
                                            className="font-urdu bidi-plaintext text-right font-semibold text-slate-900 flex-1 min-w-0"
                                          >
                                            <MathText text={step.title} dir="rtl" />
                                          </h3>
                                        ) : (
                                          <h3 className="font-display font-semibold text-base text-slate-900">
                                            <MathText text={step.title} />
                                          </h3>
                                        )}
                                      </div>

                                      <div className="flex items-center gap-1.5 shrink-0">
                                        {isStepSpeaking && (
                                          <span className="text-xs font-semibold text-teal-700 whitespace-nowrap">
                                            Speaking
                                          </span>
                                        )}
                                        {isSpeechSynthesisSupported() && (
                                          <button
                                            type="button"
                                            disabled={isPreparingVoiceForCard}
                                            onClick={() => {
                                              if (isStepSpeaking) {
                                                stopVoiceTeaching();
                                              } else {
                                                void handlePlayFromStep(item, sIdx);
                                              }
                                            }}
                                            aria-label={
                                              isStepSpeaking
                                                ? `Stop Step ${sIdx + 1}`
                                                : `Listen to Step ${sIdx + 1}`
                                            }
                                            className={`p-1.5 rounded-lg transition-colors cursor-pointer disabled:opacity-50 ${
                                              isStepSpeaking
                                                ? 'bg-teal-600 text-white hover:bg-teal-700'
                                                : 'text-slate-500 hover:text-teal-700 hover:bg-teal-50'
                                            }`}
                                          >
                                            <Volume2 className="w-4 h-4" aria-hidden="true" />
                                          </button>
                                        )}
                                      </div>
                                    </div>

                                    {step.explanation &&
                                      (stepExpIsUrdu ? (
                                        <p
                                          dir="rtl"
                                          className="font-urdu bidi-plaintext text-right text-slate-800"
                                        >
                                          <MathText text={step.explanation} dir="rtl" />
                                        </p>
                                      ) : (
                                        <p className="text-slate-700 text-base leading-relaxed">
                                          <MathText text={step.explanation} />
                                        </p>
                                      ))}

                                    {step.working && (
                                      <div
                                        dir="ltr"
                                        className="ltr-isolate rounded-xl bg-slate-50 px-4 py-3 border border-slate-200/70"
                                      >
                                        <MathBlock working={step.working} />
                                      </div>
                                    )}
                                  </li>
                                );
                              })}
                            </ol>

                            <div
                              dir={
                                containsUrduText(item.solution.finalAnswer) ? 'rtl' : 'ltr'
                              }
                              className={`rounded-xl bg-teal-50/80 border border-teal-200 p-4 sm:p-5 space-y-1.5 transition-colors ${
                                containsUrduText(item.solution.finalAnswer)
                                  ? 'bidi-plaintext'
                                  : 'ltr-isolate'
                              } ${
                                isVoiceActiveForCard &&
                                voiceSession?.stepIndex === item.solution.steps.length
                                  ? 'ring-2 ring-teal-500'
                                  : ''
                              }`}
                            >
                              <div dir="ltr" className="flex items-center justify-between gap-2">
                                <p className="font-display font-semibold text-sm text-teal-800">
                                  Final Answer
                                </p>
                                <div className="flex items-center gap-1.5">
                                  {isVoiceActiveForCard &&
                                    voiceSession?.stepIndex ===
                                      item.solution.steps.length && (
                                      <span className="text-xs font-semibold text-teal-700">
                                        Speaking
                                      </span>
                                    )}
                                  {isSpeechSynthesisSupported() && (
                                    <button
                                      type="button"
                                      disabled={isPreparingVoiceForCard}
                                      onClick={() => {
                                        const finalIdx = item.solution!.steps.length;
                                        if (
                                          isVoiceActiveForCard &&
                                          voiceSession?.stepIndex === finalIdx
                                        ) {
                                          stopVoiceTeaching();
                                        } else {
                                          void handlePlayFromStep(item, finalIdx);
                                        }
                                      }}
                                      aria-label={
                                        isVoiceActiveForCard &&
                                        voiceSession?.stepIndex ===
                                          item.solution.steps.length
                                          ? 'Stop Final Answer'
                                          : 'Listen to Final Answer'
                                      }
                                      className={`p-1.5 rounded-lg transition-colors cursor-pointer disabled:opacity-50 ${
                                        isVoiceActiveForCard &&
                                        voiceSession?.stepIndex ===
                                          item.solution.steps.length
                                          ? 'bg-teal-600 text-white hover:bg-teal-700'
                                          : 'text-teal-700 hover:bg-teal-100'
                                      }`}
                                    >
                                      <Volume2 className="w-4 h-4" aria-hidden="true" />
                                    </button>
                                  )}
                                </div>
                              </div>
                              {containsUrduText(item.solution.finalAnswer) ? (
                                <p
                                  dir="rtl"
                                  className="font-urdu bidi-plaintext text-right text-lg sm:text-xl font-semibold text-teal-950"
                                >
                                  <MathText text={item.solution.finalAnswer} dir="rtl" />
                                </p>
                              ) : (
                                <MathBlock
                                  working={item.solution.finalAnswer}
                                  className="text-lg sm:text-xl font-semibold text-teal-950"
                                />
                              )}
                            </div>
                          </div>
                        )}
                      </>
                    )}
                  </article>
                );
              })}
            </div>

            {/* Copy + Download Word Actions */}
            {solvedItemsForExport.length > 0 && !solvingProgress && (
              <div className="bg-white border border-slate-200 rounded-2xl p-5 shadow-xs space-y-3">
                {wordError && (
                  <div
                    role="alert"
                    className="flex items-start gap-2.5 rounded-xl bg-red-50 border border-red-200 px-4 py-3 text-sm text-red-900"
                  >
                    <AlertCircle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" aria-hidden="true" />
                    <p>{wordError}</p>
                  </div>
                )}

                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
                  <button
                    type="button"
                    disabled={downloadingWord}
                    onClick={handleDownloadWord}
                    className="flex-1 min-h-[50px] inline-flex items-center justify-center gap-2.5 rounded-xl bg-sky-700 hover:bg-sky-800 active:bg-sky-900 text-white font-display font-semibold text-base px-6 py-3 transition-colors whitespace-nowrap cursor-pointer disabled:opacity-70"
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

                  <button
                    type="button"
                    onClick={handleCopyAll}
                    className="min-h-[50px] inline-flex items-center justify-center gap-2 px-5 py-3 text-base font-medium text-slate-700 bg-slate-100 hover:bg-slate-200/80 rounded-xl transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {copiedAll ? (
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
              </div>
            )}
          </section>
        )}
      </main>

      {/* Crop Modal */}
      {cropSession && (
        <ImageCropModal
          file={cropSession.file}
          queueLabel={
            cropSession.queueTotal > 1
              ? `Image ${cropSession.queueIndex} of ${cropSession.queueTotal}`
              : undefined
          }
          onComplete={handleCropComplete}
          onCancel={handleCropCancel}
        />
      )}
    </div>
  );
}
