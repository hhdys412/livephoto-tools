import { describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import {
  createAndroidMotionPhoto,
  createHuaweiLivePhoto,
  createIosLivePhotoJpeg,
  extractEmbeddedVideoFromMotionPhoto,
  extractJpegOrientation,
  stripEmbeddedVideoFromJpeg,
} from './jpeg';
import { createIosLivePhotoMov, getVideoDuration, sliceVideoSegment, trimVideoFront } from './mov';
import { synthesizeLivePhotoZip } from './livephoto';
import { computeSlicePlan } from './slicer';
import { computeCenterCropRect } from '../utils/videoCropper';

function makeMinimalJpeg(): Uint8Array {
  // SOI + APP0 (JFIF) + SOS + dummy data + EOI
  return new Uint8Array([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x04, 0x4a, 0x46,
    0xff, 0xda, 0x00, 0x02, 0x11, 0x22,
    0xff, 0xd9,
  ]);
}

function makeAtom(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}

function makeMinimalMp4(moovBeforeMdat = true): Uint8Array {
  const ftyp = makeAtom('ftyp', new Uint8Array([0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0]));
  const stcoPayload = new Uint8Array(12);
  const stcoView = new DataView(stcoPayload.buffer);
  stcoView.setUint32(4, 1, false); // 1 entry
  stcoView.setUint32(8, 100, false); // initial chunk offset = 100
  const stco = makeAtom('stco', stcoPayload);
  const stbl = makeAtom('stbl', stco);
  const minf = makeAtom('minf', stbl);
  const mdia = makeAtom('mdia', minf);
  const trak = makeAtom('trak', mdia);
  const moov = makeAtom('moov', trak);
  const mdat = makeAtom('mdat', new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));

  const parts = moovBeforeMdat ? [ftyp, moov, mdat] : [ftyp, mdat, moov];
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

describe('LivePhoto binary synthesis', () => {
  const uuid = '12345678-1234-4123-8123-123456789ABC';

  it('injects Apple MakerNote ContentIdentifier into iOS JPEG', () => {
    const out = createIosLivePhotoJpeg(makeMinimalJpeg(), uuid);
    expect(out[0]).toBe(0xff);
    expect(out[1]).toBe(0xd8);
    const text = new TextDecoder('latin1').decode(out);
    expect(text).toContain('Exif\0\0');
    expect(text).toContain('Apple iOS\0');
    expect(text).toContain(uuid);
  });

  it('injects QuickTime meta and shifts stco offsets when moov precedes mdat', () => {
    const mp4 = makeMinimalMp4(true);
    const out = createIosLivePhotoMov(mp4, uuid);
    const delta = out.length - mp4.length;
    expect(delta).toBeGreaterThan(0);

    const text = new TextDecoder('latin1').decode(out);
    expect(text).toContain('com.apple.quicktime.content.identifier');
    expect(text).toContain('com.apple.quicktime.still-image-time');
    expect(text).toContain(uuid);

    // Verify stco offset was shifted by delta
    const stcoIdx = text.indexOf('stco');
    expect(stcoIdx).toBeGreaterThan(0);
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
    const newChunkOffset = view.getUint32(stcoIdx + 12, false);
    expect(newChunkOffset).toBe(100 + delta);
  });

  it('creates Android Motion Photo with XMP metadata and appended MP4', () => {
    const jpeg = makeMinimalJpeg();
    const mp4 = makeMinimalMp4(false);
    const out = createAndroidMotionPhoto(jpeg, mp4);

    const text = new TextDecoder('latin1').decode(out);
    expect(text).toContain('Exif\0\0');
    expect(text).toContain('GCamera:MotionPhoto="1"');
    expect(text).toContain('MiCamera:XMPMeta=');
    expect(text).toContain(`Item:Length="${mp4.length}"`);
    expect(text).toContain(`GCamera:MicroVideoOffset="${mp4.length}"`);

    // Verify Xiaomi EXIF tag 0x8897 = 1 (BYTE) is present in EXIF APP1
    const hasXiaomiTag = out.some((_, i) => out[i] === 0x88 && out[i + 1] === 0x97 && out[i + 2] === 0x00 && out[i + 3] === 0x01);
    expect(hasXiaomiTag).toBe(true);

    // Trailing bytes must exactly match the video bytes
    const tail = out.slice(out.length - mp4.length);
    expect(Array.from(tail)).toEqual(Array.from(mp4));
  });

  it('packages iOS and Android outputs into separate ZIP folders', async () => {
    const res = await synthesizeLivePhotoZip(makeMinimalJpeg(), makeMinimalMp4(false), {
      baseName: 'TEST_01',
      contentIdentifier: uuid,
    });

    const zip = await JSZip.loadAsync(await res.zipBlob.arrayBuffer());
    const paths = Object.keys(zip.files).sort();
    expect(paths).toEqual(['android/', 'android/MVTEST_01.jpg', 'ios/', 'ios/TEST_01.JPG', 'ios/TEST_01.MOV']);
  });

  it('extracts embedded MP4 from Android Motion Photo and returns null for plain JPEG', () => {
    const jpeg = makeMinimalJpeg();
    const mp4 = makeMinimalMp4(false);
    expect(extractEmbeddedVideoFromMotionPhoto(jpeg)).toBeNull();

    const motionPhoto = createAndroidMotionPhoto(jpeg, mp4);
    const extracted = extractEmbeddedVideoFromMotionPhoto(motionPhoto);
    expect(extracted).not.toBeNull();
    expect(Array.from(extracted!)).toEqual(Array.from(mp4));

    const stripped = stripEmbeddedVideoFromJpeg(motionPhoto);
    expect(stripped.length).toBe(motionPhoto.length - mp4.length);
  });

  it('trims overlong MP4 front duration, sample tables, and mdat payload', () => {
    // Build a 10-second MP4 (timescale=1000, 10 samples of 1000ms each, 4 bytes per sample in mdat)
    const ftyp = makeAtom('ftyp', new Uint8Array([0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0]));

    const mvhdPayload = new Uint8Array(100);
    const mvhdView = new DataView(mvhdPayload.buffer);
    mvhdView.setUint32(12, 1000, false); // timescale = 1000
    mvhdView.setUint32(16, 10000, false); // duration = 10s
    const mvhd = makeAtom('mvhd', mvhdPayload);

    const tkhdPayload = new Uint8Array(84);
    const tkhdView = new DataView(tkhdPayload.buffer);
    tkhdView.setUint32(20, 10000, false); // duration = 10s
    const tkhd = makeAtom('tkhd', tkhdPayload);

    const mdhdPayload = new Uint8Array(24);
    const mdhdView = new DataView(mdhdPayload.buffer);
    mdhdView.setUint32(12, 1000, false); // timescale = 1000
    mdhdView.setUint32(16, 10000, false); // duration = 10s
    const mdhd = makeAtom('mdhd', mdhdPayload);

    // stts: 10 samples * 1000ms
    const sttsPayload = new Uint8Array(16);
    const sttsView = new DataView(sttsPayload.buffer);
    sttsView.setUint32(4, 1, false);
    sttsView.setUint32(8, 10, false);
    sttsView.setUint32(12, 1000, false);
    const stts = makeAtom('stts', sttsPayload);

    // stsz: 10 samples, 4 bytes each
    const stszPayload = new Uint8Array(12 + 10 * 4);
    const stszView = new DataView(stszPayload.buffer);
    stszView.setUint32(4, 0, false);
    stszView.setUint32(8, 10, false);
    for (let i = 0; i < 10; i++) stszView.setUint32(12 + i * 4, 4, false);
    const stsz = makeAtom('stsz', stszPayload);

    // stsc: 1 sample per chunk
    const stscPayload = new Uint8Array(20);
    const stscView = new DataView(stscPayload.buffer);
    stscView.setUint32(4, 1, false);
    stscView.setUint32(8, 1, false);
    stscView.setUint32(12, 1, false);
    stscView.setUint32(16, 1, false);
    const stsc = makeAtom('stsc', stscPayload);

    // mdat payload: 40 bytes (10 chunks * 4 bytes)
    const mdatPayload = new Uint8Array(40);
    for (let i = 0; i < 40; i++) mdatPayload[i] = i + 1;
    const mdat = makeAtom('mdat', mdatPayload);

    // Place mdat before moov so initial chunk offsets are known: ftyp.length + 8 + i*4
    const mdatDataStart = ftyp.length + 8;
    const stcoPayload = new Uint8Array(8 + 10 * 4);
    const stcoView = new DataView(stcoPayload.buffer);
    stcoView.setUint32(4, 10, false);
    for (let i = 0; i < 10; i++) stcoView.setUint32(8 + i * 4, mdatDataStart + i * 4, false);
    const stco = makeAtom('stco', stcoPayload);

    const stbl = makeAtom('stbl', new Uint8Array([...stts, ...stsz, ...stsc, ...stco]));
    const minf = makeAtom('minf', stbl);
    const mdia = makeAtom('mdia', new Uint8Array([...mdhd, ...minf]));
    const trak = makeAtom('trak', new Uint8Array([...tkhd, ...mdia]));
    const moov = makeAtom('moov', new Uint8Array([...mvhd, ...trak]));
    const mp4 = new Uint8Array([...ftyp, ...mdat, ...moov]);

    const trimmed = trimVideoFront(mp4, 3);
    expect(trimmed.trimmed).toBe(true);
    expect(trimmed.originalDuration).toBe(10);
    expect(trimmed.duration).toBe(3);
    expect(trimmed.bytes.length).toBeLessThan(mp4.length);

    // Re-running trim with 3s on already-trimmed video should be a no-op
    const secondPass = trimVideoFront(trimmed.bytes, 3);
    expect(secondPass.trimmed).toBe(false);
    expect(secondPass.duration).toBe(3);
  });

  it('preserves EXIF Orientation (0x0112) across Android Motion Photo and iOS Live Photo', () => {
    // Build a JPEG with Little-Endian EXIF Orientation = 6 (90° CW portrait)
    const tiff = new Uint8Array(26);
    const v = new DataView(tiff.buffer);
    tiff[0] = 0x49; tiff[1] = 0x49; // "II"
    v.setUint16(2, 42, true);
    v.setUint32(4, 8, true);
    v.setUint16(8, 1, true); // 1 entry
    v.setUint16(10, 0x0112, true); // Orientation
    v.setUint16(12, 3, true); // SHORT
    v.setUint32(14, 1, true);
    v.setUint16(18, 6, true); // value = 6
    const exifPayload = new Uint8Array([0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff]);
    const segLen = exifPayload.length + 2;
    const portraitJpeg = new Uint8Array([
      0xff, 0xd8,
      0xff, 0xe1, (segLen >> 8) & 0xff, segLen & 0xff, ...exifPayload,
      0xff, 0xda, 0x00, 0x02, 0x11, 0x22,
      0xff, 0xd9,
    ]);

    expect(extractJpegOrientation(portraitJpeg)).toBe(6);

    const androidOut = createAndroidMotionPhoto(portraitJpeg, makeMinimalMp4(false));
    expect(extractJpegOrientation(androidOut)).toBe(6);

    const iosOut = createIosLivePhotoJpeg(portraitJpeg, uuid);
    expect(extractJpegOrientation(iosOut)).toBe(6);
  });

  it('computes slice plans matching non-overlap, overlap, and skip intro/outro rules', () => {
    // 49.8s / 3s -> 16 slices (matches reference screenshot)
    const standard = computeSlicePlan(49.8, {
      segmentDuration: 3,
      overlapEnabled: false,
      overlapInterval: 1,
      skipIntro: 0,
      skipOutro: 0,
      crop3x4: false,
    });
    expect(standard.length).toBe(16);
    expect(standard[0]).toEqual({ index: 1, start: 0, end: 3 });
    expect(standard[15]).toEqual({ index: 16, start: 45, end: 48 });

    // 5s, 3s segment, 1s overlap -> 0-3, 1-4, 2-5
    const overlap = computeSlicePlan(5, {
      segmentDuration: 3,
      overlapEnabled: true,
      overlapInterval: 1,
      skipIntro: 0,
      skipOutro: 0,
      crop3x4: false,
    });
    expect(overlap.map((r) => [r.start, r.end])).toEqual([
      [0, 3],
      [1, 4],
      [2, 5],
    ]);

    // 12s, skipIntro=2, skipOutro=1, seg=3 -> 2-5, 5-8, 8-11
    const skipped = computeSlicePlan(12, {
      segmentDuration: 3,
      overlapEnabled: false,
      overlapInterval: 1,
      skipIntro: 2,
      skipOutro: 1,
      crop3x4: false,
    });
    expect(skipped.map((r) => [r.start, r.end])).toEqual([
      [2, 5],
      [5, 8],
      [8, 11],
    ]);
  });

  it('slices arbitrary MP4 time ranges and computes even 3:4 portrait crop rectangles', () => {
    // Build 10s MP4 with 10 samples (1s each) and stss keyframes at 1, 4, 7, 10
    const ftyp = makeAtom('ftyp', new Uint8Array([0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0]));
    const mvhdPayload = new Uint8Array(100);
    new DataView(mvhdPayload.buffer).setUint32(12, 1000, false);
    new DataView(mvhdPayload.buffer).setUint32(16, 10000, false);
    const mvhd = makeAtom('mvhd', mvhdPayload);

    const tkhdPayload = new Uint8Array(84);
    new DataView(tkhdPayload.buffer).setUint32(20, 10000, false);
    const tkhd = makeAtom('tkhd', tkhdPayload);

    const mdhdPayload = new Uint8Array(24);
    new DataView(mdhdPayload.buffer).setUint32(12, 1000, false);
    new DataView(mdhdPayload.buffer).setUint32(16, 10000, false);
    const mdhd = makeAtom('mdhd', mdhdPayload);

    const sttsPayload = new Uint8Array(16);
    const sttsView = new DataView(sttsPayload.buffer);
    sttsView.setUint32(4, 1, false);
    sttsView.setUint32(8, 10, false);
    sttsView.setUint32(12, 1000, false);
    const stts = makeAtom('stts', sttsPayload);

    const stssPayload = new Uint8Array(8 + 4 * 4);
    const stssView = new DataView(stssPayload.buffer);
    stssView.setUint32(4, 4, false);
    [1, 4, 7, 10].forEach((k, idx) => stssView.setUint32(8 + idx * 4, k, false));
    const stss = makeAtom('stss', stssPayload);

    const stszPayload = new Uint8Array(12 + 10 * 4);
    const stszView = new DataView(stszPayload.buffer);
    stszView.setUint32(8, 10, false);
    for (let i = 0; i < 10; i++) stszView.setUint32(12 + i * 4, 4, false);
    const stsz = makeAtom('stsz', stszPayload);

    const stscPayload = new Uint8Array(20);
    const stscView = new DataView(stscPayload.buffer);
    stscView.setUint32(4, 1, false);
    stscView.setUint32(8, 1, false);
    stscView.setUint32(12, 1, false);
    stscView.setUint32(16, 1, false);
    const stsc = makeAtom('stsc', stscPayload);

    const mdatPayload = new Uint8Array(40);
    for (let i = 0; i < 40; i++) mdatPayload[i] = i + 1;
    const mdat = makeAtom('mdat', mdatPayload);

    const mdatDataStart = ftyp.length + 8;
    const stcoPayload = new Uint8Array(8 + 10 * 4);
    const stcoView = new DataView(stcoPayload.buffer);
    stcoView.setUint32(4, 10, false);
    for (let i = 0; i < 10; i++) stcoView.setUint32(8 + i * 4, mdatDataStart + i * 4, false);
    const stco = makeAtom('stco', stcoPayload);

    const stbl = makeAtom('stbl', new Uint8Array([...stts, ...stss, ...stsz, ...stsc, ...stco]));
    const minf = makeAtom('minf', stbl);
    const mdia = makeAtom('mdia', new Uint8Array([...mdhd, ...minf]));
    const trak = makeAtom('trak', new Uint8Array([...tkhd, ...mdia]));
    const moov = makeAtom('moov', new Uint8Array([...mvhd, ...trak]));
    const mp4 = new Uint8Array([...ftyp, ...mdat, ...moov]);

    const slice = sliceVideoSegment(mp4, 3, 6);
    expect(getVideoDuration(slice)).toBe(3);
    expect(slice.length).toBeLessThan(mp4.length);

    // 1920x1080 landscape -> center 3:4 portrait scaled to maxEdge 960 -> 720x960
    const crop = computeCenterCropRect(1920, 1080, true, 960);
    expect(crop.sw).toBe(810);
    expect(crop.sh).toBe(1080);
    expect(crop.sx).toBe(555);
    expect(crop.outWidth).toBe(720);
    expect(crop.outHeight).toBe(960);
  });

  it('creates HarmonyOS / Huawei Moving Picture with 40-byte LIVE_ footer and extracts it back', () => {
    const jpeg = makeMinimalJpeg();
    const mp4 = makeMinimalMp4(false);
    const hw = createHuaweiLivePhoto(jpeg, mp4);

    // Last 40 bytes: 20-byte cover info + 20-byte "LIVE_<mp4.length>" (pure MP4 byte length)
    const footer = new TextDecoder('latin1').decode(hw.slice(hw.length - 40));
    expect(footer.length).toBe(40);
    expect(footer.startsWith('0:0')).toBe(true);
    const liveTag = footer.slice(20).trim();
    expect(liveTag).toBe(`LIVE_${mp4.length}`);

    // Seeking to fileLength - 40 - mp4.length must land exactly on the MP4 ftyp start
    const extractedSlice = hw.slice(hw.length - 40 - mp4.length, hw.length - 40);
    expect(Array.from(extractedSlice)).toEqual(Array.from(mp4));

    // extractEmbeddedVideoFromMotionPhoto should also strip the 40-byte footer cleanly
    const extracted = extractEmbeddedVideoFromMotionPhoto(hw);
    expect(extracted).not.toBeNull();
    expect(Array.from(extracted!)).toEqual(Array.from(mp4));
  });
});
