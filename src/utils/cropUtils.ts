import type { PercentCrop } from 'react-image-crop';

const MAX_LONGEST_SIDE_PX = 1600;
const MAX_NORMALIZE_SIDE_PX = 3200;
const MAX_OUTPUT_BYTES = 1.5 * 1024 * 1024;
const QUALITY_STEPS = [0.85, 0.75, 0.65, 0.55];
const MIN_CROP_SIZE_PX = 50;

export function isHeicFile(file: File): boolean {
  const type = file.type.toLowerCase();
  return (
    type === 'image/heic' ||
    type === 'image/heif' ||
    /\.(heic|heif)$/i.test(file.name)
  );
}

export function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to load image'));
    img.src = src;
  });
}

function clampByte(val: number): number {
  if (val < 0) return 0;
  if (val > 255) return 255;
  return val;
}

function enhanceCanvasForReading(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
): void {
  const imageData = ctx.getImageData(0, 0, width, height);
  const data = imageData.data;

  // Sample every 4th pixel to determine if image is mostly black/dark text on white paper
  let totalSampled = 0;
  let coloredPixels = 0;

  for (let i = 0; i < data.length; i += 16) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    const spread = maxC - minC;

    totalSampled++;
    if (spread > 30 && maxC > 45) {
      coloredPixels++;
    }
  }

  const colorFraction = totalSampled > 0 ? coloredPixels / totalSampled : 1;
  const isMonochromeText = colorFraction < 0.025;

  if (isMonochromeText) {
    const contrast = 1.18;
    const midpoint = 136;
    for (let i = 0; i < data.length; i += 4) {
      const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      const enhanced = clampByte(Math.round((lum - midpoint) * contrast + midpoint));
      data[i] = enhanced;
      data[i + 1] = enhanced;
      data[i + 2] = enhanced;
    }
  } else {
    const contrast = 1.08;
    const midpoint = 128;
    for (let i = 0; i < data.length; i += 4) {
      data[i] = clampByte(Math.round((data[i] - midpoint) * contrast + midpoint));
      data[i + 1] = clampByte(Math.round((data[i + 1] - midpoint) * contrast + midpoint));
      data[i + 2] = clampByte(Math.round((data[i + 2] - midpoint) * contrast + midpoint));
    }
  }

  ctx.putImageData(imageData, 0, 0);
}

function canvasToJpegBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('Canvas JPEG export failed'))),
      'image/jpeg',
      quality,
    );
  });
}

async function exportOptimizedJpeg(canvas: HTMLCanvasElement): Promise<Blob> {
  let latestBlob = await canvasToJpegBlob(canvas, QUALITY_STEPS[0]);

  for (let i = 0; i < QUALITY_STEPS.length; i++) {
    if (i > 0) {
      latestBlob = await canvasToJpegBlob(canvas, QUALITY_STEPS[i]);
    }
    if (latestBlob.size <= MAX_OUTPUT_BYTES) {
      return latestBlob;
    }
  }

  return latestBlob;
}

/**
 * Converts HEIC if needed and bakes EXIF orientation into a clean upright image URL
 * before displaying the crop screen.
 */
export async function prepareImageForCropper(file: File): Promise<string> {
  let sourceBlob: Blob = file;

  if (isHeicFile(file)) {
    try {
      const heic2any = (await import('heic2any')).default;
      const converted = await heic2any({
        blob: file,
        toType: 'image/jpeg',
        quality: 0.92,
      });
      sourceBlob = Array.isArray(converted) ? converted[0] : converted;
    } catch (err) {
      console.error('[Maths Helper] HEIC conversion failed, trying native browser decode:', err);
    }
  }

  // Apply EXIF orientation cleanly once using createImageBitmap
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(sourceBlob, {
        imageOrientation: 'from-image',
      });

      try {
        const longest = Math.max(bitmap.width, bitmap.height);
        const scale = longest > MAX_NORMALIZE_SIDE_PX ? MAX_NORMALIZE_SIDE_PX / longest : 1;
        const w = Math.max(1, Math.round(bitmap.width * scale));
        const h = Math.max(1, Math.round(bitmap.height * scale));

        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(bitmap, 0, 0, w, h);
          const normalizedBlob = await canvasToJpegBlob(canvas, 0.94);
          return URL.createObjectURL(normalizedBlob);
        }
      } finally {
        bitmap.close();
      }
    } catch (err) {
      console.error('[Maths Helper] EXIF bitmap normalization fallback:', err);
    }
  }

  return URL.createObjectURL(sourceBlob);
}

export async function rotateImageUrl90(src: string): Promise<string> {
  const img = await loadImageElement(src);
  const outWidth = img.naturalHeight;
  const outHeight = img.naturalWidth;

  const canvas = document.createElement('canvas');
  canvas.width = outWidth;
  canvas.height = outHeight;

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Could not get 2D canvas context for rotation');
  }

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, outWidth, outHeight);
  ctx.translate(outWidth / 2, outHeight / 2);
  ctx.rotate(Math.PI / 2);
  ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);

  const blob = await canvasToJpegBlob(canvas, 0.94);
  return URL.createObjectURL(blob);
}

export async function cropAndOptimizeImage(
  imageSrc: string,
  percentCrop: PercentCrop,
): Promise<
  | { blob: Blob; previewUrl: string; mimeType: string; width: number; height: number }
  | { tooSmall: true }
> {
  const img = await loadImageElement(imageSrc);

  const srcX = Math.max(0, Math.round((percentCrop.x / 100) * img.naturalWidth));
  const srcY = Math.max(0, Math.round((percentCrop.y / 100) * img.naturalHeight));
  const srcW = Math.min(
    img.naturalWidth - srcX,
    Math.round((percentCrop.width / 100) * img.naturalWidth),
  );
  const srcH = Math.min(
    img.naturalHeight - srcY,
    Math.round((percentCrop.height / 100) * img.naturalHeight),
  );

  if (srcW < MIN_CROP_SIZE_PX || srcH < MIN_CROP_SIZE_PX) {
    return { tooSmall: true };
  }

  // Downscale if longest side > 1600 px; never upscale small images
  const longestSide = Math.max(srcW, srcH);
  const scale = longestSide > MAX_LONGEST_SIDE_PX ? MAX_LONGEST_SIDE_PX / longestSide : 1;
  const outW = Math.max(1, Math.round(srcW * scale));
  const outH = Math.max(1, Math.round(srcH * scale));

  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Could not get 2D canvas context for cropping');
  }

  // White background for transparent PNG/WEBP images
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, outW, outH);
  ctx.drawImage(img, srcX, srcY, srcW, srcH, 0, 0, outW, outH);

  // Light contrast & smart grayscale enhancement for paper text
  enhanceCanvasForReading(ctx, outW, outH);

  // Export as JPEG with adaptive quality (0.85 -> 0.75 -> 0.65 -> 0.55) to stay <= 1.5 MB
  const blob = await exportOptimizedJpeg(canvas);

  return {
    blob,
    previewUrl: URL.createObjectURL(blob),
    mimeType: 'image/jpeg',
    width: outW,
    height: outH,
  };
}

export async function optimizeFullImageFallback(
  file: File,
): Promise<{ blob: Blob; previewUrl: string; mimeType: string }> {
  let tempUrl: string | null = null;
  try {
    tempUrl = await prepareImageForCropper(file);
    const full = await cropAndOptimizeImage(tempUrl, {
      unit: '%',
      x: 0,
      y: 0,
      width: 100,
      height: 100,
    });
    if (!('tooSmall' in full)) {
      return {
        blob: full.blob,
        previewUrl: full.previewUrl,
        mimeType: full.mimeType,
      };
    }
  } catch (err) {
    console.error('[Maths Helper] Full image optimization fallback failed:', err);
  } finally {
    if (tempUrl) {
      URL.revokeObjectURL(tempUrl);
    }
  }

  return {
    blob: file,
    previewUrl: URL.createObjectURL(file),
    mimeType: file.type || 'image/jpeg',
  };
}

export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      if (commaIdx === -1) {
        reject(new Error('Failed to encode image as base64'));
        return;
      }
      resolve(result.slice(commaIdx + 1));
    };
    reader.onerror = () => reject(new Error('Failed to read image blob'));
    reader.readAsDataURL(blob);
  });
}
