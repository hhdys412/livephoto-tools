/**
 * JPEG binary utilities for iOS Live Photo (Apple MakerNote ContentIdentifier)
 * and Android Motion Photo (XMP GCamera:MotionPhoto + appended MP4).
 */

const textEncoder = new TextEncoder();

function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((sum, arr) => sum + arr.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const arr of arrays) {
    out.set(arr, offset);
    offset += arr.length;
  }
  return out;
}

function writeUint16BE(view: DataView, offset: number, value: number): void {
  view.setUint16(offset, value, false);
}

function writeUint32BE(view: DataView, offset: number, value: number): void {
  view.setUint32(offset, value, false);
}

function asciiBytes(str: string, nullTerminate = false): Uint8Array {
  const encoded = textEncoder.encode(str);
  if (!nullTerminate) return encoded;
  const out = new Uint8Array(encoded.length + 1);
  out.set(encoded, 0);
  out[encoded.length] = 0;
  return out;
}

export function isJpeg(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8;
}

interface JpegSegment {
  marker: number;
  data: Uint8Array;
}

/**
 * Parse a JPEG into its header segments (before SOS 0xFFDA) and the entropy-coded image tail.
 */
function parseJpeg(bytes: Uint8Array): { segments: JpegSegment[]; tail: Uint8Array } {
  if (!isJpeg(bytes)) {
    throw new Error('Input image is not a valid JPEG file');
  }

  const segments: JpegSegment[] = [];
  let pos = 2;

  while (pos + 1 < bytes.length) {
    if (bytes[pos] !== 0xff) {
      throw new Error(`Invalid JPEG marker at offset ${pos}`);
    }
    while (pos < bytes.length && bytes[pos] === 0xff) {
      pos++;
    }
    if (pos >= bytes.length) break;
    const marker = bytes[pos++];

    // SOS (0xDA) or EOI (0xD9) -> everything from marker onwards is tail
    if (marker === 0xda || marker === 0xd9) {
      return {
        segments,
        tail: bytes.slice(pos - 2),
      };
    }

    // Standalone markers without length
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      segments.push({ marker, data: new Uint8Array(0) });
      continue;
    }

    if (pos + 2 > bytes.length) break;
    const length = (bytes[pos] << 8) | bytes[pos + 1];
    if (length < 2 || pos + length > bytes.length) {
      throw new Error(`Invalid JPEG segment length ${length} at offset ${pos}`);
    }
    const data = bytes.slice(pos + 2, pos + length);
    segments.push({ marker, data });
    pos += length;
  }

  return { segments, tail: new Uint8Array([0xff, 0xd9]) };
}

function serializeJpeg(segments: JpegSegment[], tail: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [new Uint8Array([0xff, 0xd8])];
  for (const seg of segments) {
    if (seg.data.length === 0 && (seg.marker === 0x01 || (seg.marker >= 0xd0 && seg.marker <= 0xd8))) {
      parts.push(new Uint8Array([0xff, seg.marker]));
      continue;
    }
    const len = seg.data.length + 2;
    const header = new Uint8Array([0xff, seg.marker, (len >> 8) & 0xff, len & 0xff]);
    parts.push(header, seg.data);
  }
  parts.push(tail);
  return concatBytes(...parts);
}

function startsWithAscii(bytes: Uint8Array, prefix: string): boolean {
  if (bytes.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (bytes[i] !== prefix.charCodeAt(i)) return false;
  }
  return true;
}

const VALID_MP4_NEXT_BOXES = new Set(['moov', 'mdat', 'free', 'wide', 'skip', 'uuid', 'meta', 'pdin']);

function isValidMp4At(bytes: Uint8Array, offset: number): boolean {
  if (offset < 0 || offset + 16 > bytes.length) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ftypSize = view.getUint32(offset, false);
  if (ftypSize < 16 || ftypSize > 128 || offset + ftypSize > bytes.length) return false;
  if (
    bytes[offset + 4] !== 0x66 || // 'f'
    bytes[offset + 5] !== 0x74 || // 't'
    bytes[offset + 6] !== 0x79 || // 'y'
    bytes[offset + 7] !== 0x70 // 'p'
  ) {
    return false;
  }
  // If there is a next box, verify its FourCC is a valid ISO BMFF top-level box
  if (offset + ftypSize + 8 <= bytes.length) {
    const nextType = String.fromCharCode(
      bytes[offset + ftypSize + 4],
      bytes[offset + ftypSize + 5],
      bytes[offset + ftypSize + 6],
      bytes[offset + ftypSize + 7]
    );
    if (!VALID_MP4_NEXT_BOXES.has(nextType)) return false;
  }
  return true;
}

/**
 * Extract embedded MP4 video from an Android Motion Photo / Live Photo JPEG.
 * Supports Google MotionPhoto V1 (Container:Directory), legacy MicroVideoOffset,
 * and Xiaomi/Samsung/Huawei/OPPO/Vivo Motion Photos via MP4 `ftyp` signature scan.
 * Returns null if the file is not a Motion Photo.
 */
export function extractEmbeddedVideoFromMotionPhoto(bytes: Uint8Array): Uint8Array | null {
  if (!isJpeg(bytes)) return null;

  // Strategy 1: Parse XMP metadata for explicit video byte length
  try {
    const { segments } = parseJpeg(bytes);
    const xmpSeg = segments.find(
      (s) => s.marker === 0xe1 && startsWithAscii(s.data, 'http://ns.adobe.com/xap/1.0/\0')
    );
    if (xmpSeg) {
      const xmpText = new TextDecoder('utf-8', { fatal: false }).decode(xmpSeg.data);
      const patterns = [
        /Item:Semantic="MotionPhoto"[^>]*?Item:Length="(\d+)"/,
        /Item:Length="(\d+)"[^>]*?Item:Semantic="MotionPhoto"/,
        /Item:Mime="video\/mp4"[^>]*?Item:Length="(\d+)"/,
        /GCamera:MicroVideoOffset="(\d+)"/,
      ];
      for (const re of patterns) {
        const match = xmpText.match(re);
        if (match) {
          const videoLen = parseInt(match[1], 10);
          const start = bytes.length - videoLen;
          if (videoLen > 0 && start > 0 && isValidMp4At(bytes, start)) {
            return bytes.slice(start);
          }
        }
      }
    }
  } catch {
    // Fall through to binary signature scan
  }

  // Strategy 1b: Huawei / HarmonyOS 40-byte `LIVE_<videoLength>` footer
  // Real HarmonyOS layout: [JPEG] + [MP4 (videoLength)] + [20B coverField] + [20B "LIVE_<videoLength>"]
  if (bytes.length > 56) {
    const tailStr = new TextDecoder('latin1').decode(bytes.subarray(bytes.length - 20));
    const match = tailStr.match(/^LIVE_(\d+)/);
    if (match) {
      const liveVal = parseInt(match[1], 10);
      const startStandard = bytes.length - 40 - liveVal;
      if (liveVal > 0 && startStandard > 0 && isValidMp4At(bytes, startStandard)) {
        return bytes.slice(startStandard, bytes.length - 40);
      }
      // Fallback for legacy trailers where liveVal included the 40-byte footer
      const startWithFooter = bytes.length - liveVal;
      if (liveVal > 40 && startWithFooter > 0 && isValidMp4At(bytes, startWithFooter)) {
        return bytes.slice(startWithFooter, bytes.length - 40);
      }
    }
  }

  // Strategy 2: Scan for embedded MP4 `ftyp` box after JPEG header
  for (let i = 128; i <= bytes.length - 16; i++) {
    if (
      bytes[i] === 0x66 && // 'f'
      bytes[i + 1] === 0x74 && // 't'
      bytes[i + 2] === 0x79 && // 'y'
      bytes[i + 3] === 0x70 // 'p'
    ) {
      const start = i - 4;
      if (isValidMp4At(bytes, start)) {
        // If this is a Huawei/HarmonyOS Live Photo ending with 40-byte `LIVE_<offset>` footer, strip the footer
        if (bytes.length - start > 40) {
          const tailStr = new TextDecoder('latin1').decode(bytes.subarray(bytes.length - 20));
          if (/^LIVE_\d+/.test(tailStr)) {
            return bytes.slice(start, bytes.length - 40);
          }
        }
        return bytes.slice(start);
      }
    }
  }

  return null;
}

/**
 * Create a Huawei / HarmonyOS 2.0-4.0 Moving Picture (Live Photo).
 * Format: [JPEG with preserved EXIF Orientation] + [MP4 video bytes] + [40-byte Huawei LIVE_ footer]
 * where bytes 0..19 are cover info ("0:0" right-padded with spaces to 20 bytes)
 * and bytes 20..39 are "LIVE_<videoLength + 40>" right-padded with spaces to 20 bytes.
 */
export function createHuaweiLivePhoto(jpegBytes: Uint8Array, videoBytes: Uint8Array): Uint8Array {
  const cleanJpeg = stripEmbeddedVideoFromJpeg(jpegBytes);
  const orientation = extractJpegOrientation(cleanJpeg);
  const { segments, tail } = parseJpeg(cleanJpeg);
  const filtered = segments.filter(
    (s) =>
      !(
        s.marker === 0xe1 &&
        (startsWithAscii(s.data, 'http://ns.adobe.com/xap/1.0/\0') ||
          startsWithAscii(s.data, 'Exif\0\0'))
      )
  );
  // Minimal clean EXIF preserving Orientation (0x0112)
  const tiff = new Uint8Array(26);
  const view = new DataView(tiff.buffer);
  tiff[0] = 0x4d;
  tiff[1] = 0x4d;
  writeUint16BE(view, 2, 0x002a);
  writeUint32BE(view, 4, 8);
  writeUint16BE(view, 8, 1);
  writeUint16BE(view, 10, 0x0112);
  writeUint16BE(view, 12, 3);
  writeUint32BE(view, 14, 1);
  writeUint16BE(view, 18, orientation);
  writeUint32BE(view, 22, 0);
  const exifData = concatBytes(new Uint8Array([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]), tiff);

  const jpegWithExif = serializeJpeg([{ marker: 0xe1, data: exifData }, ...filtered], tail);

  const coverField = '0:0'.padEnd(20, ' ');
  const liveField = `LIVE_${videoBytes.length}`.padEnd(20, ' ');
  const footer = asciiBytes(coverField + liveField, false);

  return concatBytes(jpegWithExif, videoBytes, footer);
}

/**
 * Strip any appended Motion Photo video bytes from a JPEG so it contains only the clean still image.
 */
export function stripEmbeddedVideoFromJpeg(bytes: Uint8Array): Uint8Array {
  const embedded = extractEmbeddedVideoFromMotionPhoto(bytes);
  if (!embedded) return bytes;
  return bytes.slice(0, bytes.length - embedded.length);
}

/**
 * Build Apple MakerNote binary payload containing tag 0x0011 (ContentIdentifier).
 */
function buildAppleMakerNote(contentIdentifier: string): Uint8Array {
  const header = asciiBytes('Apple iOS', true); // 10 bytes
  const versionAndEndian = new Uint8Array([0x00, 0x01, 0x4d, 0x4d]); // 4 bytes: ver=1, "MM"
  const uuidBytes = asciiBytes(contentIdentifier, true);

  // MakerNote layout (offsets relative to MakerNote start):
  // 0..9   : "Apple iOS\0" (10)
  // 10..13 : 0x0001 "MM" (4)
  // 14..15 : entryCount = 1 (2)
  // 16..27 : IFD entry (12)
  // 28..31 : nextIFD = 0 (4)
  // 32..   : uuidBytes
  const valueOffset = 32;
  const totalLen = valueOffset + uuidBytes.length;
  const buf = new Uint8Array(totalLen);
  const view = new DataView(buf.buffer);

  buf.set(header, 0);
  buf.set(versionAndEndian, 10);
  writeUint16BE(view, 14, 1); // 1 entry
  writeUint16BE(view, 16, 0x0011); // Tag 17: ContentIdentifier
  writeUint16BE(view, 18, 2); // Type: ASCII
  writeUint32BE(view, 20, uuidBytes.length); // Count
  writeUint32BE(view, 24, valueOffset); // Offset
  writeUint32BE(view, 28, 0); // Next IFD
  buf.set(uuidBytes, valueOffset);

  return buf;
}

/**
 * Extract EXIF IFD0 Orientation tag (0x0112) from a JPEG (supports both II little-endian and MM big-endian).
 * Returns 1 (normal) if absent or unreadable.
 */
export function extractJpegOrientation(jpegBytes: Uint8Array): number {
  try {
    const { segments } = parseJpeg(jpegBytes);
    const exifSeg = segments.find(
      (s) => s.marker === 0xe1 && startsWithAscii(s.data, 'Exif\0\0')
    );
    if (!exifSeg || exifSeg.data.length < 14) return 1;

    const tiff = exifSeg.data.subarray(6);
    const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
    const isLE = tiff[0] === 0x49 && tiff[1] === 0x49;
    const isBE = tiff[0] === 0x4d && tiff[1] === 0x4d;
    if (!isLE && !isBE) return 1;

    const ifd0Offset = view.getUint32(4, isLE);
    if (ifd0Offset + 2 > tiff.length) return 1;
    const entryCount = view.getUint16(ifd0Offset, isLE);

    for (let i = 0; i < entryCount; i++) {
      const pos = ifd0Offset + 2 + i * 12;
      if (pos + 12 > tiff.length) break;
      const tag = view.getUint16(pos, isLE);
      if (tag === 0x0112) {
        const val = view.getUint16(pos + 8, isLE);
        return val >= 1 && val <= 8 ? val : 1;
      }
    }
  } catch {
    // Ignore malformed EXIF
  }
  return 1;
}

/**
 * Build an EXIF APP1 payload (starting with "Exif\0\0") containing IFD0 (Make + Orientation + ExifIFD) -> Apple MakerNote.
 */
function buildIosExifApp1Data(contentIdentifier: string, orientation = 1): Uint8Array {
  const makerNote = buildAppleMakerNote(contentIdentifier);
  const makeStr = asciiBytes('Apple', true); // 6 bytes

  // TIFF layout (offsets relative to TIFF header start):
  // 0..7   : TIFF header "MM\0*\0\0\0\x08" (8 bytes)
  // 8..    : IFD0 (2 + 3*12 + 4 = 42 bytes) -> ends at 50
  //   Entry 1: Make (0x010F), ASCII (2), count=6, offset=50
  //   Entry 2: Orientation (0x0112), SHORT (3), count=1, value=orientation
  //   Entry 3: ExifIFDPointer (0x8769), LONG (4), count=1, value=56
  // 50..55 : "Apple\0" (6 bytes)
  // 56..   : ExifIFD (2 + 1*12 + 4 = 18 bytes) -> ends at 74
  //   Entry 1: MakerNote (0x927C), UNDEFINED (7), count=makerNote.length, offset=74
  // 74..   : makerNote bytes

  const ifd0Offset = 8;
  const makeOffset = 50;
  const exifIfdOffset = 56;
  const makerNoteOffset = 74;
  const tiffLen = makerNoteOffset + makerNote.length;

  const tiff = new Uint8Array(tiffLen);
  const view = new DataView(tiff.buffer);

  // TIFF Header (Big-Endian)
  tiff[0] = 0x4d; // 'M'
  tiff[1] = 0x4d; // 'M'
  writeUint16BE(view, 2, 0x002a);
  writeUint32BE(view, 4, ifd0Offset);

  // IFD0
  writeUint16BE(view, ifd0Offset, 3); // 3 entries
  // Entry 1: Make (0x010F)
  writeUint16BE(view, ifd0Offset + 2, 0x010f);
  writeUint16BE(view, ifd0Offset + 4, 2); // ASCII
  writeUint32BE(view, ifd0Offset + 6, makeStr.length);
  writeUint32BE(view, ifd0Offset + 10, makeOffset);
  // Entry 2: Orientation (0x0112)
  writeUint16BE(view, ifd0Offset + 14, 0x0112);
  writeUint16BE(view, ifd0Offset + 16, 3); // SHORT
  writeUint32BE(view, ifd0Offset + 18, 1);
  writeUint16BE(view, ifd0Offset + 22, orientation);
  // Entry 3: ExifIFDPointer (0x8769)
  writeUint16BE(view, ifd0Offset + 26, 0x8769);
  writeUint16BE(view, ifd0Offset + 28, 4); // LONG
  writeUint32BE(view, ifd0Offset + 30, 1);
  writeUint32BE(view, ifd0Offset + 34, exifIfdOffset);
  // Next IFD0 = 0
  writeUint32BE(view, ifd0Offset + 38, 0);

  // Make string
  tiff.set(makeStr, makeOffset);

  // ExifIFD
  writeUint16BE(view, exifIfdOffset, 1); // 1 entry
  // Entry 1: MakerNote (0x927C)
  writeUint16BE(view, exifIfdOffset + 2, 0x927c);
  writeUint16BE(view, exifIfdOffset + 4, 7); // UNDEFINED
  writeUint32BE(view, exifIfdOffset + 6, makerNote.length);
  writeUint32BE(view, exifIfdOffset + 10, makerNoteOffset);
  // Next ExifIFD = 0
  writeUint32BE(view, exifIfdOffset + 14, 0);

  // MakerNote payload
  tiff.set(makerNote, makerNoteOffset);

  const exifPrefix = new Uint8Array([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]); // "Exif\0\0"
  return concatBytes(exifPrefix, tiff);
}

/**
 * Create an iOS Live Photo JPEG with Apple MakerNote ContentIdentifier (preserving EXIF Orientation).
 */
export function createIosLivePhotoJpeg(jpegBytes: Uint8Array, contentIdentifier: string): Uint8Array {
  const cleanJpeg = stripEmbeddedVideoFromJpeg(jpegBytes);
  const orientation = extractJpegOrientation(cleanJpeg);
  const { segments, tail } = parseJpeg(cleanJpeg);
  // Remove existing EXIF APP1 segments to avoid duplicate/conflicting MakerNotes
  const filtered = segments.filter(
    (s) => !(s.marker === 0xe1 && startsWithAscii(s.data, 'Exif\0\0'))
  );
  const exifData = buildIosExifApp1Data(contentIdentifier, orientation);
  const newSegments: JpegSegment[] = [{ marker: 0xe1, data: exifData }, ...filtered];
  return serializeJpeg(newSegments, tail);
}

/**
 * Build an EXIF APP1 payload (starting with "Exif\0\0") with Orientation (0x0112)
 * and ExifIFD tag 0x8897 = 1 (BYTE), which Xiaomi MIUI / HyperOS Gallery requires
 * to recognize a JPEG as a Motion Photo / Live Photo.
 */
function buildAndroidMicroVideoExifApp1Data(orientation = 1): Uint8Array {
  // TIFF layout (Big-Endian):
  // 0..7   : TIFF header "MM\0*\0\0\0\x08" (8 bytes)
  // 8..37  : IFD0 (2 + 2*12 + 4 = 30 bytes) -> ends at 38
  //   Entry 1: Orientation (0x0112), SHORT (3), count=1, value=orientation
  //   Entry 2: ExifIFDPointer (0x8769), LONG (4), count=1, value=38
  // 38..55 : ExifIFD (2 + 1*12 + 4 = 18 bytes) -> ends at 56
  //   Entry 1: Xiaomi MicroVideo flag (0x8897), BYTE (1), count=1, value=0x01000000 (1 in BE)
  const tiff = new Uint8Array(56);
  const view = new DataView(tiff.buffer);

  tiff[0] = 0x4d; // 'M'
  tiff[1] = 0x4d; // 'M'
  writeUint16BE(view, 2, 0x002a);
  writeUint32BE(view, 4, 8);

  // IFD0
  writeUint16BE(view, 8, 2);
  // Entry 1: Orientation (0x0112)
  writeUint16BE(view, 10, 0x0112);
  writeUint16BE(view, 12, 3); // SHORT
  writeUint32BE(view, 14, 1);
  writeUint16BE(view, 18, orientation);
  // Entry 2: ExifIFDPointer (0x8769)
  writeUint16BE(view, 22, 0x8769);
  writeUint16BE(view, 24, 4); // LONG
  writeUint32BE(view, 26, 1);
  writeUint32BE(view, 30, 38);
  writeUint32BE(view, 34, 0);

  // ExifIFD
  writeUint16BE(view, 38, 1);
  writeUint16BE(view, 40, 0x8897); // MicroVideo flag (Xiaomi / MIUI Gallery)
  writeUint16BE(view, 42, 1); // BYTE
  writeUint32BE(view, 44, 1);
  tiff[48] = 1; // value = 1 (left-aligned in 4-byte value field for BE BYTE)
  writeUint32BE(view, 52, 0);

  const exifPrefix = new Uint8Array([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]); // "Exif\0\0"
  return concatBytes(exifPrefix, tiff);
}

/**
 * Build XMP APP1 payload for Android Motion Photo.
 * Supports Google MotionPhoto V1 (Container:Directory), legacy MicroVideoOffset,
 * and Xiaomi MIUI / HyperOS Gallery (MiCamera:XMPMeta + GCamera:MicroVideo).
 */
function buildAndroidMotionPhotoXmp(videoLength: number, presentationTimestampUs = 0): Uint8Array {
  const xmpHeader = asciiBytes('http://ns.adobe.com/xap/1.0/', true);
  const xmpXml = `<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="Adobe XMP Core 5.1.0-jc003">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about=""
      xmlns:GCamera="http://ns.google.com/photos/1.0/camera/"
      xmlns:MiCamera="http://ns.xiaomi.com/photos/1.0/camera/"
      xmlns:Container="http://ns.google.com/photos/1.0/container/"
      xmlns:Item="http://ns.google.com/photos/1.0/container/item/"
      GCamera:MotionPhoto="1"
      GCamera:MotionPhotoVersion="1"
      GCamera:MotionPhotoPresentationTimestampUs="${presentationTimestampUs}"
      GCamera:MicroVideo="1"
      GCamera:MicroVideoVersion="1"
      GCamera:MicroVideoOffset="${videoLength}"
      GCamera:MicroVideoPresentationTimestampUs="${presentationTimestampUs}"
      MiCamera:XMPMeta="&lt;?xml version='1.0' encoding='UTF-8' standalone='yes' ?&gt;">
      <Container:Directory>
        <rdf:Seq>
          <rdf:li rdf:parseType="Resource">
            <Container:Item
              Item:Mime="image/jpeg"
              Item:Semantic="Primary"
              Item:Length="0"
              Item:Padding="0"/>
          </rdf:li>
          <rdf:li rdf:parseType="Resource">
            <Container:Item
              Item:Mime="video/mp4"
              Item:Semantic="MotionPhoto"
              Item:Length="${videoLength}"
              Item:Padding="0"/>
          </rdf:li>
        </rdf:Seq>
      </Container:Directory>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>`;

  return concatBytes(xmpHeader, textEncoder.encode(xmpXml));
}

/**
 * Create an Android Motion Photo (JPEG with EXIF 0x8897 + XMP MotionPhoto metadata + appended MP4 video).
 */
export function createAndroidMotionPhoto(
  jpegBytes: Uint8Array,
  videoBytes: Uint8Array,
  presentationTimestampUs = 0
): Uint8Array {
  const cleanJpeg = stripEmbeddedVideoFromJpeg(jpegBytes);
  const orientation = extractJpegOrientation(cleanJpeg);
  const { segments, tail } = parseJpeg(cleanJpeg);
  // Remove any existing EXIF/XMP APP1 segments so our Xiaomi+Google compatible EXIF & XMP come first cleanly
  const filtered = segments.filter(
    (s) =>
      !(
        s.marker === 0xe1 &&
        (startsWithAscii(s.data, 'http://ns.adobe.com/xap/1.0/\0') ||
          startsWithAscii(s.data, 'Exif\0\0'))
      )
  );
  const exifData = buildAndroidMicroVideoExifApp1Data(orientation);
  const xmpData = buildAndroidMotionPhotoXmp(videoBytes.length, presentationTimestampUs);
  const newSegments: JpegSegment[] = [
    { marker: 0xe1, data: exifData },
    { marker: 0xe1, data: xmpData },
    ...filtered,
  ];
  const jpegWithMeta = serializeJpeg(newSegments, tail);
  return concatBytes(jpegWithMeta, videoBytes);
}
