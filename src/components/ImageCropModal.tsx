import { useEffect, useRef, useState } from 'react';
import ReactCrop, { type Crop, type PercentCrop } from 'react-image-crop';
import { AlertCircle, Check, Loader2, RotateCw, X } from 'lucide-react';
import {
  cropAndOptimizeImage,
  optimizeFullImageFallback,
  prepareImageForCropper,
  rotateImageUrl90,
} from '../utils/cropUtils';

const INITIAL_PERCENT_CROP: PercentCrop = {
  unit: '%',
  x: 5,
  y: 5,
  width: 90,
  height: 90,
};

interface ImageCropModalProps {
  file: File;
  queueLabel?: string;
  onComplete: (result: { blob: Blob; previewUrl: string; mimeType: string }) => void;
  onCancel: () => void;
}

export function ImageCropModal({
  file,
  queueLabel,
  onComplete,
  onCancel,
}: ImageCropModalProps) {
  const [imageUrl, setImageUrl] = useState<string>('');
  const [crop, setCrop] = useState<Crop>(INITIAL_PERCENT_CROP);
  const [percentCrop, setPercentCrop] = useState<PercentCrop>(INITIAL_PERCENT_CROP);
  const [isPreparing, setIsPreparing] = useState(true);
  const [isProcessing, setIsProcessing] = useState(false);
  const [cropWarning, setCropWarning] = useState<string | null>(null);

  const createdUrlsRef = useRef<string[]>([]);

  useEffect(() => {
    let cancelled = false;
    setIsPreparing(true);
    setCropWarning(null);
    setCrop(INITIAL_PERCENT_CROP);
    setPercentCrop(INITIAL_PERCENT_CROP);

    prepareImageForCropper(file)
      .then((preparedUrl) => {
        if (cancelled) {
          URL.revokeObjectURL(preparedUrl);
          return;
        }
        createdUrlsRef.current.push(preparedUrl);
        setImageUrl(preparedUrl);
        setIsPreparing(false);
      })
      .catch((err) => {
        console.error('[Maths Helper] Failed to prepare image for cropper:', err);
        if (cancelled) return;
        const fallbackUrl = URL.createObjectURL(file);
        createdUrlsRef.current.push(fallbackUrl);
        setImageUrl(fallbackUrl);
        setIsPreparing(false);
      });

    return () => {
      cancelled = true;
      createdUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
      createdUrlsRef.current = [];
    };
  }, [file]);

  const handleRotate = async () => {
    if (!imageUrl || isProcessing || isPreparing) return;
    setIsProcessing(true);
    setCropWarning(null);
    try {
      const rotatedUrl = await rotateImageUrl90(imageUrl);
      createdUrlsRef.current.push(rotatedUrl);
      setImageUrl(rotatedUrl);
      setCrop(INITIAL_PERCENT_CROP);
      setPercentCrop(INITIAL_PERCENT_CROP);
    } catch (err) {
      console.error('[Maths Helper] Image rotation failed:', err);
    } finally {
      setIsProcessing(false);
    }
  };

  const handleCropAndContinue = async () => {
    if (!imageUrl || isProcessing || isPreparing) return;
    setIsProcessing(true);
    setCropWarning(null);

    try {
      const result = await cropAndOptimizeImage(imageUrl, percentCrop);
      if ('tooSmall' in result) {
        setCropWarning('Please select a larger area.');
        setIsProcessing(false);
        return;
      }

      onComplete({
        blob: result.blob,
        previewUrl: result.previewUrl,
        mimeType: result.mimeType,
      });
    } catch (err) {
      console.error('[Maths Helper] Crop failed, falling back to full image:', err);
      const fallback = await optimizeFullImageFallback(file);
      onComplete(fallback);
    }
  };

  const handleUseFullImage = async () => {
    if (!imageUrl || isProcessing || isPreparing) return;
    setIsProcessing(true);
    setCropWarning(null);

    try {
      const fullResult = await cropAndOptimizeImage(imageUrl, {
        unit: '%',
        x: 0,
        y: 0,
        width: 100,
        height: 100,
      });

      if ('tooSmall' in fullResult) {
        const fallback = await optimizeFullImageFallback(file);
        onComplete(fallback);
        return;
      }

      onComplete({
        blob: fullResult.blob,
        previewUrl: fullResult.previewUrl,
        mimeType: fullResult.mimeType,
      });
    } catch (err) {
      console.error('[Maths Helper] Full image processing failed, falling back:', err);
      const fallback = await optimizeFullImageFallback(file);
      onComplete(fallback);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Crop maths problem image"
      className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-6 overflow-y-auto"
    >
      <div className="w-full max-w-2xl bg-white rounded-2xl border border-slate-200 shadow-xl overflow-hidden flex flex-col max-h-[94vh]">
        {/* Header */}
        <div className="px-4 sm:px-6 py-4 border-b border-slate-100 flex items-center justify-between gap-3 shrink-0">
          <div className="min-w-0">
            <h2 className="font-display font-bold text-lg text-slate-900">
              {queueLabel ?? 'Crop Image'}
            </h2>
            <p className="text-sm text-slate-600">
              Drag the box over the part you want to solve.
            </p>
          </div>

          <button
            type="button"
            disabled={isProcessing || isPreparing}
            onClick={handleRotate}
            className="min-h-[42px] inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
          >
            <RotateCw className="w-4 h-4" aria-hidden="true" />
            <span>Rotate 90°</span>
          </button>
        </div>

        {/* Crop Canvas Area */}
        <div className="flex-1 overflow-y-auto overflow-x-hidden bg-slate-100/80 p-3 sm:p-5 flex items-center justify-center min-h-[240px]">
          {isPreparing ? (
            <div className="flex flex-col items-center gap-2 text-slate-600 py-10">
              <Loader2 className="w-6 h-6 animate-spin text-teal-600" aria-hidden="true" />
              <span className="text-sm">Loading image...</span>
            </div>
          ) : (
            imageUrl && (
              <ReactCrop
                crop={crop}
                onChange={(nextPixelCrop, nextPercentCrop) => {
                  setCrop(nextPixelCrop);
                  setPercentCrop(nextPercentCrop);
                  if (cropWarning) setCropWarning(null);
                }}
                className="max-w-full"
              >
                <img
                  src={imageUrl}
                  alt="Maths page to crop"
                  className="max-h-[55vh] w-auto max-w-full object-contain block select-none"
                  onLoad={() => {
                    setCrop(INITIAL_PERCENT_CROP);
                    setPercentCrop(INITIAL_PERCENT_CROP);
                  }}
                />
              </ReactCrop>
            )
          )}
        </div>

        {/* Tiny crop warning */}
        {cropWarning && (
          <div
            role="alert"
            className="mx-4 sm:mx-6 mt-3 flex items-center gap-2 rounded-xl bg-amber-50 border border-amber-200 px-3.5 py-2.5 text-sm text-amber-900 shrink-0"
          >
            <AlertCircle className="w-4 h-4 text-amber-600 shrink-0" aria-hidden="true" />
            <span>{cropWarning}</span>
          </div>
        )}

        {/* Footer Buttons */}
        <div className="px-4 sm:px-6 py-4 border-t border-slate-100 bg-white flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5 shrink-0">
          <button
            type="button"
            disabled={isProcessing || isPreparing}
            onClick={handleCropAndContinue}
            className="flex-1 min-h-[46px] inline-flex items-center justify-center gap-2 rounded-xl bg-teal-600 hover:bg-teal-700 text-white font-display font-semibold text-base px-5 py-2.5 transition-colors whitespace-nowrap cursor-pointer disabled:opacity-60"
          >
            {isProcessing ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                <span>Optimizing...</span>
              </>
            ) : (
              <>
                <Check className="w-4 h-4" aria-hidden="true" />
                <span>Crop &amp; Continue</span>
              </>
            )}
          </button>

          <button
            type="button"
            disabled={isProcessing || isPreparing}
            onClick={handleUseFullImage}
            className="min-h-[46px] inline-flex items-center justify-center rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-800 font-medium text-sm sm:text-base px-4 py-2.5 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
          >
            Use Full Image
          </button>

          <button
            type="button"
            disabled={isProcessing}
            onClick={onCancel}
            className="min-h-[46px] inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white hover:bg-red-50 hover:text-red-700 hover:border-red-200 text-slate-600 font-medium text-sm sm:text-base px-4 py-2.5 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
          >
            <X className="w-4 h-4" aria-hidden="true" />
            <span>Cancel</span>
          </button>
        </div>
      </div>
    </div>
  );
}
