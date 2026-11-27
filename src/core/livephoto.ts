import JSZip from 'jszip';
import { createAndroidMotionPhoto, createIosLivePhotoJpeg } from './jpeg';
import { createIosLivePhotoMov } from './mov';

export interface LivePhotoResult {
  zipBlob: Blob;
  contentIdentifier: string;
  baseName: string;
  files: {
    iosJpeg: { path: string; size: number };
    iosMov: { path: string; size: number };
    androidMotionPhoto: { path: string; size: number };
  };
}

export function generateContentIdentifier(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().toUpperCase();
  }
  // Fallback RFC4122 v4 UUID
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'
    .replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      const v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    })
    .toUpperCase();
}

/**
 * Synthesize both iOS Live Photo (JPG + MOV) and Android Motion Photo (single JPG)
 * and package them into a ZIP archive with separate `ios/` and `android/` folders.
 */
export async function synthesizeLivePhotoZip(
  jpegBytes: Uint8Array,
  videoBytes: Uint8Array,
  options?: {
    baseName?: string;
    contentIdentifier?: string;
  }
): Promise<LivePhotoResult> {
  const contentIdentifier = options?.contentIdentifier ?? generateContentIdentifier();
  const baseName = (options?.baseName?.trim() || `IMG_${Date.now().toString().slice(-4)}`).replace(
    /[^a-zA-Z0-9_-]/g,
    '_'
  );

  const iosJpegBytes = createIosLivePhotoJpeg(jpegBytes, contentIdentifier);
  const iosMovBytes = createIosLivePhotoMov(videoBytes, contentIdentifier);
  const androidMotionPhotoBytes = createAndroidMotionPhoto(jpegBytes, videoBytes);

  const iosJpegPath = `ios/${baseName}.JPG`;
  const iosMovPath = `ios/${baseName}.MOV`;
  const androidPath = `android/MV${baseName}.jpg`;

  const zip = new JSZip();
  zip.file(iosJpegPath, iosJpegBytes);
  zip.file(iosMovPath, iosMovBytes);
  zip.file(androidPath, androidMotionPhotoBytes);

  const zipBlob = await zip.generateAsync({
    type: 'blob',
    compression: 'STORE', // JPEG/MOV are already compressed; STORE makes export instant
  });

  return {
    zipBlob,
    contentIdentifier,
    baseName,
    files: {
      iosJpeg: { path: iosJpegPath, size: iosJpegBytes.length },
      iosMov: { path: iosMovPath, size: iosMovBytes.length },
      androidMotionPhoto: { path: androidPath, size: androidMotionPhotoBytes.length },
    },
  };
}
