import { ArrayBufferTarget, Muxer } from 'mp4-muxer';
import { fileToJpegBytes } from './imageConverter';

export interface CropRect {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  outWidth: number;
  outHeight: number;
}

/**
 * Calculate center crop rectangle for 3:4 portrait aspect ratio (Xiaohongshu friendly)
 * with even output dimensions suitable for H.264 yuv420p encoding.
 */
export function computeCenterCropRect(
  srcWidth: number,
  srcHeight: number,
  crop3x4: boolean,
  maxEdge = 960
): CropRect {
  let sx = 0;
  let sy = 0;
  let sw = srcWidth;
  let sh = srcHeight;

  if (crop3x4 && srcWidth > 0 && srcHeight > 0) {
    const targetAspect = 3 / 4;
    const srcAspect = srcWidth / srcHeight;
    if (srcAspect > targetAspect) {
      sh = srcHeight;
      sw = Math.round(srcHeight * targetAspect);
      sx = Math.round((srcWidth - sw) / 2);
      sy = 0;
    } else {
      sw = srcWidth;
      sh = Math.round(srcWidth / targetAspect);
      sx = 0;
      sy = Math.round((srcHeight - sh) / 2);
    }
  }

  let outWidth = sw;
  let outHeight = sh;
  const maxDim = Math.max(outWidth, outHeight);
  if (maxDim > maxEdge) {
    const scale = maxEdge / maxDim;
    outWidth = Math.round(outWidth * scale);
    outHeight = Math.round(outHeight * scale);
  }

  // H.264 requires even dimensions
  outWidth = Math.max(2, outWidth & ~1);
  outHeight = Math.max(2, outHeight & ~1);

  return { sx, sy, sw, sh, outWidth, outHeight };
}

function seekVideo(video: HTMLVideoElement, timeSec: number): Promise<void> {
  return new Promise((resolve) => {
    const clamped = Math.max(0, Math.min(timeSec, Math.max(0, (video.duration || 0) - 0.02)));
    if (Math.abs(video.currentTime - clamped) < 0.015 && video.readyState >= 2) {
      resolve();
      return;
    }
    const onSeeked = () => {
      cleanup();
      resolve();
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, 600);
    const cleanup = () => {
      clearTimeout(timer);
      video.removeEventListener('seeked', onSeeked);
    };
    video.addEventListener('seeked', onSeeked, { once: true });
    video.currentTime = clamped;
  });
}

/**
 * Extract a single JPEG cover frame from a loaded HTMLVideoElement at `timeSec`.
 */
export async function extractFrameJpeg(
  video: HTMLVideoElement,
  timeSec: number,
  crop3x4: boolean,
  quality = 0.92
): Promise<Uint8Array> {
  await seekVideo(video, timeSec);
  const rect = computeCenterCropRect(
    video.videoWidth || 1080,
    video.videoHeight || 1920,
    crop3x4,
    1440
  );

  const canvas = document.createElement('canvas');
  canvas.width = rect.outWidth;
  canvas.height = rect.outHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable');
  ctx.drawImage(video, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, rect.outWidth, rect.outHeight);

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('Failed to encode cover frame'))),
      'image/jpeg',
      quality
    );
  });
  return new Uint8Array(await blob.arrayBuffer());
}

/**
 * Convert a user-selected cover image file to JPEG bytes, optionally center-cropped to 3:4 portrait.
 */
export async function prepareCoverImageJpeg(
  file: File,
  crop3x4: boolean,
  quality = 0.94
): Promise<Uint8Array> {
  if (!crop3x4) {
    return fileToJpegBytes(file, quality);
  }

  const bitmap = await createImageBitmap(file);
  const rect = computeCenterCropRect(bitmap.width, bitmap.height, true, 1440);
  const canvas = document.createElement('canvas');
  canvas.width = rect.outWidth;
  canvas.height = rect.outHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    bitmap.close();
    throw new Error('Canvas 2D context unavailable');
  }
  ctx.drawImage(bitmap, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, rect.outWidth, rect.outHeight);
  bitmap.close();

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('Failed to encode cropped cover image'))),
      'image/jpeg',
      quality
    );
  });
  return new Uint8Array(await blob.arrayBuffer());
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('VideoEncoder timeout')), ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

/**
 * Re-encode a cropped 3:4 portrait video segment using WebCodecs VideoEncoder + mp4-muxer.
 * Includes strict queue backpressure, error tracking, and flush timeout so Android MediaCodec
 * never deadlocks on multi-slice exports. Returns null if unsupported or stalled.
 */
export async function encodeCropped3x4VideoSegment(
  video: HTMLVideoElement,
  startSec: number,
  endSec: number,
  fps = 15,
  onFrameProgress?: (done: number, total: number) => void
): Promise<Uint8Array | null> {
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') {
    return null;
  }

  const rect = computeCenterCropRect(
    video.videoWidth || 1080,
    video.videoHeight || 1920,
    true,
    960
  );

  const codecCandidates = ['avc1.42001f', 'avc1.4d0028', 'avc1.640028'];
  let chosenCodec: string | null = null;
  for (const codec of codecCandidates) {
    try {
      const support = await VideoEncoder.isConfigSupported({
        codec,
        width: rect.outWidth,
        height: rect.outHeight,
        bitrate: 2_000_000,
        framerate: fps,
      });
      if (support.supported) {
        chosenCodec = codec;
        break;
      }
    } catch {
      // Try next codec
    }
  }
  if (!chosenCodec) return null;

  const target = new ArrayBufferTarget();
  const muxer = new Muxer({
    target,
    video: {
      codec: 'avc',
      width: rect.outWidth,
      height: rect.outHeight,
    },
    fastStart: 'in-memory',
  });

  let encoderFailed = false;
  let chunkCount = 0;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      chunkCount++;
      muxer.addVideoChunk(chunk, meta);
    },
    error: () => {
      encoderFailed = true;
    },
  });

  try {
    encoder.configure({
      codec: chosenCodec,
      width: rect.outWidth,
      height: rect.outHeight,
      bitrate: 2_000_000,
      framerate: fps,
    });

    const canvas = document.createElement('canvas');
    canvas.width = rect.outWidth;
    canvas.height = rect.outHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    const duration = Math.max(0.5, endSec - startSec);
    const totalFrames = Math.max(2, Math.round(duration * fps));
    const frameDurationUs = Math.round(1_000_000 / fps);

    for (let i = 0; i < totalFrames; i++) {
      if (encoderFailed || encoder.state !== 'configured') {
        return null;
      }

      // Backpressure: wait for Android MediaCodec queue to drain before feeding more frames
      let waitMs = 0;
      while (encoder.encodeQueueSize > 3 && !encoderFailed && encoder.state === 'configured') {
        await sleep(15);
        waitMs += 15;
        if (waitMs > 3000) {
          return null;
        }
      }
      if (encoderFailed || encoder.state !== 'configured') {
        return null;
      }

      const t = startSec + i / fps;
      await seekVideo(video, t);
      ctx.drawImage(video, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, rect.outWidth, rect.outHeight);

      const frame = new VideoFrame(canvas, {
        timestamp: i * frameDurationUs,
        duration: frameDurationUs,
      });
      try {
        encoder.encode(frame, { keyFrame: i === 0 || i % fps === 0 });
      } finally {
        frame.close();
      }

      if (onFrameProgress && (i % 3 === 0 || i === totalFrames - 1)) {
        onFrameProgress(i + 1, totalFrames);
      }
    }

    if (encoderFailed || encoder.state !== 'configured') {
      return null;
    }

    await withTimeout(encoder.flush(), 5000);
    if (encoderFailed || chunkCount === 0) {
      return null;
    }

    muxer.finalize();
    return new Uint8Array(target.buffer);
  } catch {
    return null;
  } finally {
    try {
      if (encoder.state !== 'closed') {
        encoder.close();
      }
    } catch {
      // Ignore close error
    }
    // Brief cooldown so Android MediaCodec releases hardware codec slot before next slice
    await sleep(60);
  }
}
