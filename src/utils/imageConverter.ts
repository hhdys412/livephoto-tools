import { isJpeg, stripEmbeddedVideoFromJpeg } from '../core/jpeg';

/**
 * Ensure any user-selected image file (JPEG, PNG, WebP, etc.) is converted to JPEG bytes.
 * If the file is already a valid JPEG, strips any appended Motion Photo video and returns clean JPEG bytes.
 */
export async function fileToJpegBytes(file: File, quality = 0.94): Promise<Uint8Array> {
  const raw = new Uint8Array(await file.arrayBuffer());
  if (isJpeg(raw)) {
    return stripEmbeddedVideoFromJpeg(raw);
  }

  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    bitmap.close();
    throw new Error('Failed to initialize Canvas 2D context');
  }
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('Failed to encode image as JPEG'))),
      'image/jpeg',
      quality
    );
  });

  return new Uint8Array(await blob.arrayBuffer());
}
