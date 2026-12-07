import JSZip from 'jszip';
import { createAndroidMotionPhoto, createIosLivePhotoJpeg } from './jpeg';
import { generateContentIdentifier } from './livephoto';
import { createIosLivePhotoMov } from './mov';

export interface SliceConfig {
  segmentDuration: number; // seconds, e.g. 3
  overlapEnabled: boolean;
  overlapInterval: number; // seconds, e.g. 1
  skipIntro: number; // seconds, e.g. 0
  skipOutro: number; // seconds, e.g. 0
  crop3x4: boolean;
}

export interface SliceRange {
  index: number; // 1-based
  start: number; // seconds
  end: number; // seconds
}

export interface GeneratedSlice {
  index: number;
  start: number;
  end: number;
  coverJpeg: Uint8Array;
  videoBytes: Uint8Array;
  coverUrl: string;
  videoUrl: string;
  selected: boolean;
}

/**
 * Compute slice time ranges from video duration and user config.
 * Matches standard Live Photo slicing rules:
 * - Non-overlapping: step = segmentDuration (e.g. 49.8s / 3s -> 16 slices: 0-3, 3-6, ..., 45-48)
 * - Overlapping: step = min(overlapInterval, segmentDuration) (e.g. 3s every 1s -> 0-3, 1-4, 2-5)
 */
export function computeSlicePlan(totalDuration: number, config: SliceConfig): SliceRange[] {
  const segDur = Math.max(0.5, config.segmentDuration);
  const skipIntro = Math.max(0, config.skipIntro);
  const skipOutro = Math.max(0, config.skipOutro);
  const usableStart = skipIntro;
  const usableEnd = Math.max(usableStart, totalDuration - skipOutro);
  const usableDur = usableEnd - usableStart;

  if (usableDur <= 0.1) return [];

  const step = config.overlapEnabled
    ? Math.max(0.5, Math.min(config.overlapInterval, segDur))
    : segDur;

  const ranges: SliceRange[] = [];
  let t = usableStart;
  let idx = 1;

  while (t + segDur <= usableEnd + 0.05) {
    ranges.push({
      index: idx++,
      start: Number(t.toFixed(2)),
      end: Number(Math.min(t + segDur, usableEnd).toFixed(2)),
    });
    t += step;
    if (ranges.length >= 200) break; // safety cap
  }

  // If usable duration is shorter than 1 full segment (but > 0.3s), still output 1 slice
  if (ranges.length === 0 && usableDur >= 0.3) {
    ranges.push({
      index: 1,
      start: Number(usableStart.toFixed(2)),
      end: Number(usableEnd.toFixed(2)),
    });
  }

  return ranges;
}

/**
 * Package multiple sliced Live Photos into a single ZIP with separate `ios/` and `android/` folders.
 */
export async function synthesizeBatchLivePhotoZip(
  slices: Array<{ index: number; coverJpeg: Uint8Array; videoBytes: Uint8Array }>,
  baseName = 'SLICE'
): Promise<{ zipBlob: Blob; count: number }> {
  const safeBase = (baseName.trim() || 'SLICE').replace(/[^a-zA-Z0-9_-]/g, '_');
  const zip = new JSZip();

  for (const slice of slices) {
    const padIdx = String(slice.index).padStart(2, '0');
    const name = `${safeBase}_${padIdx}`;
    const contentId = generateContentIdentifier();

    const iosJpeg = createIosLivePhotoJpeg(slice.coverJpeg, contentId);
    const iosMov = createIosLivePhotoMov(slice.videoBytes, contentId);
    const androidJpg = createAndroidMotionPhoto(slice.coverJpeg, slice.videoBytes);

    zip.file(`ios/${name}.JPG`, iosJpeg);
    zip.file(`ios/${name}.MOV`, iosMov);
    zip.file(`android/MV${name}.jpg`, androidJpg);
  }

  const zipBlob = await zip.generateAsync({
    type: 'blob',
    compression: 'STORE',
  });

  return { zipBlob, count: slices.length };
}
