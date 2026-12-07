/**
 * QuickTime / ISO BMFF binary utilities for iOS Live Photo MOV metadata injection.
 *
 * Injects `com.apple.quicktime.content.identifier` and `com.apple.quicktime.still-image-time`
 * into the `moov/meta` atom and updates `stco`/`co64` chunk offsets if `moov` precedes `mdat`.
 */

const textEncoder = new TextEncoder();

interface Atom {
  type: string;
  offset: number;
  size: number;
  headerSize: number;
  data: Uint8Array;
}

function readFourCC(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3]
  );
}

function writeFourCC(bytes: Uint8Array, offset: number, fourcc: string): void {
  for (let i = 0; i < 4; i++) {
    bytes[offset + i] = fourcc.charCodeAt(i) & 0xff;
  }
}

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

function makeAtom(type: string, payload: Uint8Array): Uint8Array {
  const size = 8 + payload.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  view.setUint32(0, size, false);
  writeFourCC(out, 4, type);
  out.set(payload, 8);
  return out;
}

function parseAtoms(bytes: Uint8Array, start = 0, end = bytes.length): Atom[] {
  const atoms: Atom[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = start;

  while (pos + 8 <= end) {
    let size = view.getUint32(pos, false);
    const type = readFourCC(bytes, pos + 4);
    let headerSize = 8;

    if (size === 1) {
      if (pos + 16 > end) break;
      const high = view.getUint32(pos + 8, false);
      const low = view.getUint32(pos + 12, false);
      size = high * 0x100000000 + low;
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }

    if (size < headerSize || pos + size > end) {
      break;
    }

    atoms.push({
      type,
      offset: pos,
      size,
      headerSize,
      data: bytes.slice(pos, pos + size),
    });
    pos += size;
  }

  return atoms;
}

/**
 * Build QuickTime `meta` atom with `hdlr` (mdta), `keys`, and `ilst` for iOS Live Photo.
 */
function buildQuickTimeMetaAtom(contentIdentifier: string): Uint8Array {
  // 1. hdlr atom (33 bytes)
  const hdlrPayload = new Uint8Array(25);
  // version(1) + flags(3) = 0, pre_defined(4) = 0
  writeFourCC(hdlrPayload, 8, 'mdta');
  // reserved(12) = 0, name = "\0" (1)
  const hdlr = makeAtom('hdlr', hdlrPayload);

  // 2. keys atom
  const key1Bytes = textEncoder.encode('com.apple.quicktime.content.identifier');
  const key2Bytes = textEncoder.encode('com.apple.quicktime.still-image-time');

  const key1Atom = makeAtom('mdta', key1Bytes);
  const key2Atom = makeAtom('mdta', key2Bytes);

  const keysHeader = new Uint8Array(8);
  const keysView = new DataView(keysHeader.buffer);
  keysView.setUint32(0, 0, false); // version + flags
  keysView.setUint32(4, 2, false); // entry_count = 2
  const keys = makeAtom('keys', concatBytes(keysHeader, key1Atom, key2Atom));

  // 3. ilst atom
  // Item 1: content.identifier (UTF-8 string, data type = 1)
  const idBytes = textEncoder.encode(contentIdentifier);
  const data1Header = new Uint8Array(8);
  const data1View = new DataView(data1Header.buffer);
  data1View.setUint32(0, 1, false); // type = 1 (UTF-8)
  data1View.setUint32(4, 0, false); // locale = 0
  const data1 = makeAtom('data', concatBytes(data1Header, idBytes));

  const item1 = new Uint8Array(8 + data1.length);
  const item1View = new DataView(item1.buffer);
  item1View.setUint32(0, item1.length, false);
  item1View.setUint32(4, 1, false); // 1-based key index = 1
  item1.set(data1, 8);

  // Item 2: still-image-time (signed 32-bit BE int = 0, data type = 21)
  const data2Payload = new Uint8Array(12);
  const data2View = new DataView(data2Payload.buffer);
  data2View.setUint32(0, 21, false); // type = 21 (BE signed integer)
  data2View.setUint32(4, 0, false); // locale = 0
  data2View.setInt32(8, 0, false); // value = 0
  const data2 = makeAtom('data', data2Payload);

  const item2 = new Uint8Array(8 + data2.length);
  const item2View = new DataView(item2.buffer);
  item2View.setUint32(0, item2.length, false);
  item2View.setUint32(4, 2, false); // 1-based key index = 2
  item2.set(data2, 8);

  const ilst = makeAtom('ilst', concatBytes(item1, item2));

  return makeAtom('meta', concatBytes(hdlr, keys, ilst));
}

const CONTAINER_ATOMS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts']);

/**
 * Recursively shift all chunk offsets in `stco` and `co64` atoms inside a `moov` buffer.
 */
function shiftChunkOffsetsInPlace(buf: Uint8Array, start: number, end: number, delta: number): void {
  if (delta === 0) return;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let pos = start;

  while (pos + 8 <= end) {
    let size = view.getUint32(pos, false);
    const type = readFourCC(buf, pos + 4);
    let headerSize = 8;

    if (size === 1 && pos + 16 <= end) {
      const high = view.getUint32(pos + 8, false);
      const low = view.getUint32(pos + 12, false);
      size = high * 0x100000000 + low;
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }

    if (size < headerSize || pos + size > end) break;

    if (CONTAINER_ATOMS.has(type)) {
      shiftChunkOffsetsInPlace(buf, pos + headerSize, pos + size, delta);
    } else if (type === 'stco') {
      const entryCount = view.getUint32(pos + headerSize + 4, false);
      for (let i = 0; i < entryCount; i++) {
        const entryPos = pos + headerSize + 8 + i * 4;
        if (entryPos + 4 <= pos + size) {
          const oldVal = view.getUint32(entryPos, false);
          view.setUint32(entryPos, oldVal + delta, false);
        }
      }
    } else if (type === 'co64') {
      const entryCount = view.getUint32(pos + headerSize + 4, false);
      for (let i = 0; i < entryCount; i++) {
        const entryPos = pos + headerSize + 8 + i * 8;
        if (entryPos + 8 <= pos + size) {
          const oldVal = view.getBigUint64(entryPos, false);
          view.setBigUint64(entryPos, oldVal + BigInt(delta), false);
        }
      }
    }

    pos += size;
  }
}

/**
 * Create an iOS Live Photo MOV from an MP4/MOV video buffer by injecting
 * QuickTime `com.apple.quicktime.content.identifier` metadata into `moov/meta`.
 */
export function createIosLivePhotoMov(videoBytes: Uint8Array, contentIdentifier: string): Uint8Array {
  const topAtoms = parseAtoms(videoBytes);
  const moovIdx = topAtoms.findIndex((a) => a.type === 'moov');
  if (moovIdx === -1) {
    throw new Error('Invalid video file: missing MP4/MOV moov atom');
  }
  const mdatIdx = topAtoms.findIndex((a) => a.type === 'mdat');

  const moovAtom = topAtoms[moovIdx];
  const moovChildren = parseAtoms(moovAtom.data, moovAtom.headerSize, moovAtom.data.length);
  const keptChildren = moovChildren.filter((c) => c.type !== 'meta').map((c) => c.data);
  const metaAtom = buildQuickTimeMetaAtom(contentIdentifier);
  const newMoov = makeAtom('moov', concatBytes(...keptChildren, metaAtom));

  // If moov appears before mdat, mdat shifts by delta -> update stco/co64 offsets
  const delta = newMoov.length - moovAtom.size;
  if (mdatIdx !== -1 && moovIdx < mdatIdx && delta !== 0) {
    shiftChunkOffsetsInPlace(newMoov, 8, newMoov.length, delta);
  }

  const outputAtoms = topAtoms.map((atom, idx) => {
    if (idx === moovIdx) return newMoov;
    return atom.data;
  });

  return concatBytes(...outputAtoms);
}

export interface TrimVideoResult {
  bytes: Uint8Array;
  originalDuration: number;
  duration: number;
  trimmed: boolean;
}

function readUint64BE(view: DataView, offset: number): number {
  const high = view.getUint32(offset, false);
  const low = view.getUint32(offset + 4, false);
  return high * 0x100000000 + low;
}

function writeUint64BE(view: DataView, offset: number, value: number): void {
  const high = Math.floor(value / 0x100000000);
  const low = value >>> 0;
  view.setUint32(offset, high, false);
  view.setUint32(offset + 4, low, false);
}

function readTimescaleAndDuration(atomData: Uint8Array): { timescale: number; duration: number; version: number } {
  const view = new DataView(atomData.buffer, atomData.byteOffset, atomData.byteLength);
  const version = atomData[8];
  if (version === 1) {
    return {
      version,
      timescale: view.getUint32(8 + 20, false),
      duration: readUint64BE(view, 8 + 24),
    };
  }
  return {
    version,
    timescale: view.getUint32(8 + 12, false),
    duration: view.getUint32(8 + 16, false),
  };
}

function updateTimescaleDuration(atomData: Uint8Array, newDuration: number): Uint8Array {
  const copy = new Uint8Array(atomData);
  const view = new DataView(copy.buffer);
  const version = copy[8];
  if (version === 1) {
    writeUint64BE(view, 8 + 24, Math.max(0, Math.round(newDuration)));
  } else {
    view.setUint32(8 + 16, Math.max(0, Math.round(newDuration)), false);
  }
  return copy;
}

function updateTkhdDuration(atomData: Uint8Array, newDuration: number): Uint8Array {
  const copy = new Uint8Array(atomData);
  const view = new DataView(copy.buffer);
  const version = copy[8];
  if (version === 1) {
    writeUint64BE(view, 8 + 28, Math.max(0, Math.round(newDuration)));
  } else {
    view.setUint32(8 + 20, Math.max(0, Math.round(newDuration)), false);
  }
  return copy;
}

function clampElstDuration(elstData: Uint8Array, maxDuration: number): Uint8Array {
  const copy = new Uint8Array(elstData);
  const view = new DataView(copy.buffer);
  const version = copy[8];
  const entryCount = view.getUint32(12, false);
  let pos = 16;
  for (let i = 0; i < entryCount; i++) {
    if (version === 1) {
      if (pos + 20 > copy.length) break;
      const segDur = readUint64BE(view, pos);
      if (segDur > maxDuration) {
        writeUint64BE(view, pos, Math.round(maxDuration));
      }
      pos += 20;
    } else {
      if (pos + 12 > copy.length) break;
      const segDur = view.getUint32(pos, false);
      if (segDur > maxDuration) {
        view.setUint32(pos, Math.round(maxDuration), false);
      }
      pos += 12;
    }
  }
  return copy;
}

function trimStts(sttsData: Uint8Array, targetMediaDur: number): {
  atom: Uint8Array;
  keptSamples: number;
  actualMediaDur: number;
} {
  const view = new DataView(sttsData.buffer, sttsData.byteOffset, sttsData.byteLength);
  const entryCount = view.getUint32(12, false);
  const newEntries: Array<{ count: number; delta: number }> = [];
  let keptSamples = 0;
  let actualMediaDur = 0;

  for (let i = 0; i < entryCount; i++) {
    const pos = 16 + i * 8;
    if (pos + 8 > sttsData.length) break;
    const count = view.getUint32(pos, false);
    const delta = view.getUint32(pos + 4, false);

    if (delta === 0) {
      newEntries.push({ count, delta });
      keptSamples += count;
      continue;
    }

    const remainingDur = targetMediaDur - actualMediaDur;
    if (remainingDur <= 0 && keptSamples > 0) break;

    const maxTake = Math.min(count, Math.max(keptSamples === 0 ? 1 : 0, Math.floor(remainingDur / delta)));
    if (maxTake > 0) {
      newEntries.push({ count: maxTake, delta });
      keptSamples += maxTake;
      actualMediaDur += maxTake * delta;
    }
    if (maxTake < count) break;
  }

  const payload = new Uint8Array(8 + newEntries.length * 8);
  const outView = new DataView(payload.buffer);
  outView.setUint32(0, view.getUint32(8, false), false); // version + flags
  outView.setUint32(4, newEntries.length, false);
  for (let i = 0; i < newEntries.length; i++) {
    outView.setUint32(8 + i * 8, newEntries[i].count, false);
    outView.setUint32(12 + i * 8, newEntries[i].delta, false);
  }
  return { atom: makeAtom('stts', payload), keptSamples, actualMediaDur };
}

function trimCtts(cttsData: Uint8Array, keptSamples: number): Uint8Array {
  const view = new DataView(cttsData.buffer, cttsData.byteOffset, cttsData.byteLength);
  const entryCount = view.getUint32(12, false);
  const newEntries: Array<{ count: number; offset: number }> = [];
  let remaining = keptSamples;

  for (let i = 0; i < entryCount && remaining > 0; i++) {
    const pos = 16 + i * 8;
    if (pos + 8 > cttsData.length) break;
    const count = view.getUint32(pos, false);
    const offset = view.getUint32(pos + 4, false);
    const take = Math.min(count, remaining);
    newEntries.push({ count: take, offset });
    remaining -= take;
  }

  const payload = new Uint8Array(8 + newEntries.length * 8);
  const outView = new DataView(payload.buffer);
  outView.setUint32(0, view.getUint32(8, false), false);
  outView.setUint32(4, newEntries.length, false);
  for (let i = 0; i < newEntries.length; i++) {
    outView.setUint32(8 + i * 8, newEntries[i].count, false);
    outView.setUint32(12 + i * 8, newEntries[i].offset, false);
  }
  return makeAtom('ctts', payload);
}

function trimStss(stssData: Uint8Array, keptSamples: number): Uint8Array {
  const view = new DataView(stssData.buffer, stssData.byteOffset, stssData.byteLength);
  const entryCount = view.getUint32(12, false);
  const kept: number[] = [];
  for (let i = 0; i < entryCount; i++) {
    const pos = 16 + i * 4;
    if (pos + 4 > stssData.length) break;
    const sampleNum = view.getUint32(pos, false);
    if (sampleNum <= keptSamples) kept.push(sampleNum);
  }
  const payload = new Uint8Array(8 + kept.length * 4);
  const outView = new DataView(payload.buffer);
  outView.setUint32(0, view.getUint32(8, false), false);
  outView.setUint32(4, kept.length, false);
  for (let i = 0; i < kept.length; i++) {
    outView.setUint32(8 + i * 4, kept[i], false);
  }
  return makeAtom('stss', payload);
}

function trimStsz(stszData: Uint8Array, keptSamples: number): { atom: Uint8Array; sampleSizes: number[] } {
  const view = new DataView(stszData.buffer, stszData.byteOffset, stszData.byteLength);
  const fixedSize = view.getUint32(12, false);
  const sampleCount = view.getUint32(16, false);
  const finalCount = Math.min(sampleCount, keptSamples);
  const sampleSizes: number[] = [];

  if (fixedSize > 0) {
    for (let i = 0; i < finalCount; i++) sampleSizes.push(fixedSize);
    const payload = new Uint8Array(12);
    const outView = new DataView(payload.buffer);
    outView.setUint32(0, view.getUint32(8, false), false);
    outView.setUint32(4, fixedSize, false);
    outView.setUint32(8, finalCount, false);
    return { atom: makeAtom('stsz', payload), sampleSizes };
  }

  const payload = new Uint8Array(12 + finalCount * 4);
  const outView = new DataView(payload.buffer);
  outView.setUint32(0, view.getUint32(8, false), false);
  outView.setUint32(4, 0, false);
  outView.setUint32(8, finalCount, false);
  for (let i = 0; i < finalCount; i++) {
    const sz = view.getUint32(20 + i * 4, false);
    sampleSizes.push(sz);
    outView.setUint32(12 + i * 4, sz, false);
  }
  return { atom: makeAtom('stsz', payload), sampleSizes };
}

function trimStscAndChunkOffsets(
  stscData: Uint8Array,
  chunkAtom: Atom,
  keptSamples: number,
  sampleSizes: number[]
): { stsc: Uint8Array; chunkOffsetAtom: Uint8Array; maxEndByte: number } {
  const stscView = new DataView(stscData.buffer, stscData.byteOffset, stscData.byteLength);
  const stscCount = stscView.getUint32(12, false);
  const runs: Array<{ firstChunk: number; samplesPerChunk: number; descIdx: number }> = [];
  for (let i = 0; i < stscCount; i++) {
    const pos = 16 + i * 12;
    if (pos + 12 > stscData.length) break;
    runs.push({
      firstChunk: stscView.getUint32(pos, false),
      samplesPerChunk: stscView.getUint32(pos + 4, false),
      descIdx: stscView.getUint32(pos + 8, false),
    });
  }

  const chunkView = new DataView(chunkAtom.data.buffer, chunkAtom.data.byteOffset, chunkAtom.data.byteLength);
  const is64 = chunkAtom.type === 'co64';
  const totalChunks = chunkView.getUint32(12, false);
  const chunkOffsets: number[] = [];
  for (let i = 0; i < totalChunks; i++) {
    if (is64) {
      chunkOffsets.push(readUint64BE(chunkView, 16 + i * 8));
    } else {
      chunkOffsets.push(chunkView.getUint32(16 + i * 4, false));
    }
  }

  const perChunk: Array<{ samples: number; descIdx: number }> = [];
  let sampleIdx = 0;
  let maxEndByte = 0;

  for (let chunkNum = 1; chunkNum <= totalChunks && sampleIdx < keptSamples; chunkNum++) {
    let run = runs[0];
    for (let r = 0; r < runs.length; r++) {
      if (runs[r].firstChunk <= chunkNum) run = runs[r];
      else break;
    }
    if (!run) break;

    const take = Math.min(run.samplesPerChunk, keptSamples - sampleIdx);
    perChunk.push({ samples: take, descIdx: run.descIdx });

    let chunkBytes = 0;
    for (let s = 0; s < take; s++) {
      chunkBytes += sampleSizes[sampleIdx + s] ?? 0;
    }
    const endByte = chunkOffsets[chunkNum - 1] + chunkBytes;
    if (endByte > maxEndByte) maxEndByte = endByte;
    sampleIdx += take;
  }

  // Re-compress perChunk into stsc runs
  const newRuns: Array<{ firstChunk: number; samplesPerChunk: number; descIdx: number }> = [];
  for (let i = 0; i < perChunk.length; i++) {
    const prev = newRuns[newRuns.length - 1];
    if (!prev || prev.samplesPerChunk !== perChunk[i].samples || prev.descIdx !== perChunk[i].descIdx) {
      newRuns.push({
        firstChunk: i + 1,
        samplesPerChunk: perChunk[i].samples,
        descIdx: perChunk[i].descIdx,
      });
    }
  }

  const stscPayload = new Uint8Array(8 + newRuns.length * 12);
  const outStscView = new DataView(stscPayload.buffer);
  outStscView.setUint32(0, stscView.getUint32(8, false), false);
  outStscView.setUint32(4, newRuns.length, false);
  for (let i = 0; i < newRuns.length; i++) {
    outStscView.setUint32(8 + i * 12, newRuns[i].firstChunk, false);
    outStscView.setUint32(12 + i * 12, newRuns[i].samplesPerChunk, false);
    outStscView.setUint32(16 + i * 12, newRuns[i].descIdx, false);
  }

  const keptChunks = perChunk.length;
  const chunkPayload = new Uint8Array(8 + keptChunks * (is64 ? 8 : 4));
  const outChunkView = new DataView(chunkPayload.buffer);
  outChunkView.setUint32(0, chunkView.getUint32(8, false), false);
  outChunkView.setUint32(4, keptChunks, false);
  for (let i = 0; i < keptChunks; i++) {
    if (is64) {
      writeUint64BE(outChunkView, 8 + i * 8, chunkOffsets[i]);
    } else {
      outChunkView.setUint32(8 + i * 4, chunkOffsets[i], false);
    }
  }

  return {
    stsc: makeAtom('stsc', stscPayload),
    chunkOffsetAtom: makeAtom(chunkAtom.type, chunkPayload),
    maxEndByte,
  };
}

/**
 * Losslessly trim an MP4/MOV video to keep only the front `maxDurationSeconds`
 * by truncating sample tables (`stts`, `stsz`, `stsc`, `stco`/`co64`, `stss`, `ctts`)
 * and trimming unused trailing `mdat` bytes.
 */
export function trimVideoFront(videoBytes: Uint8Array, maxDurationSeconds = 3): TrimVideoResult {
  const topAtoms = parseAtoms(videoBytes);
  const moovIdx = topAtoms.findIndex((a) => a.type === 'moov');
  if (moovIdx === -1) {
    throw new Error('Invalid video file: missing MP4/MOV moov atom');
  }

  const moovAtom = topAtoms[moovIdx];
  const moovChildren = parseAtoms(moovAtom.data, moovAtom.headerSize, moovAtom.data.length);
  const mvhdAtom = moovChildren.find((c) => c.type === 'mvhd');
  if (!mvhdAtom) {
    return { bytes: videoBytes, originalDuration: 0, duration: 0, trimmed: false };
  }

  const { timescale: mvhdTimescale, duration: mvhdDuration } = readTimescaleAndDuration(mvhdAtom.data);
  const originalDuration = mvhdTimescale > 0 ? mvhdDuration / mvhdTimescale : 0;

  if (originalDuration <= 0 || originalDuration <= maxDurationSeconds + 0.05) {
    return {
      bytes: videoBytes,
      originalDuration,
      duration: originalDuration,
      trimmed: false,
    };
  }

  let maxTrackMovieDur = 0;
  let globalMaxEndByte = 0;

  const newMoovChildren = moovChildren.map((child) => {
    if (child.type !== 'trak') return child.data;

    const trakChildren = parseAtoms(child.data, child.headerSize, child.data.length);
    const mdiaAtom = trakChildren.find((c) => c.type === 'mdia');
    if (!mdiaAtom) return child.data;

    const mdiaChildren = parseAtoms(mdiaAtom.data, mdiaAtom.headerSize, mdiaAtom.data.length);
    const mdhdAtom = mdiaChildren.find((c) => c.type === 'mdhd');
    const minfAtom = mdiaChildren.find((c) => c.type === 'minf');
    if (!mdhdAtom || !minfAtom) return child.data;

    const { timescale: mdhdTimescale } = readTimescaleAndDuration(mdhdAtom.data);
    if (mdhdTimescale <= 0) return child.data;

    const minfChildren = parseAtoms(minfAtom.data, minfAtom.headerSize, minfAtom.data.length);
    const stblAtom = minfChildren.find((c) => c.type === 'stbl');
    if (!stblAtom) return child.data;

    const stblChildren = parseAtoms(stblAtom.data, stblAtom.headerSize, stblAtom.data.length);
    const sttsAtom = stblChildren.find((c) => c.type === 'stts');
    const stszAtom = stblChildren.find((c) => c.type === 'stsz');
    const stscAtom = stblChildren.find((c) => c.type === 'stsc');
    const chunkAtom = stblChildren.find((c) => c.type === 'stco' || c.type === 'co64');
    if (!sttsAtom || !stszAtom || !stscAtom || !chunkAtom) return child.data;

    const targetMediaDur = Math.floor(maxDurationSeconds * mdhdTimescale);
    const { atom: newStts, keptSamples, actualMediaDur } = trimStts(sttsAtom.data, targetMediaDur);
    const { atom: newStsz, sampleSizes } = trimStsz(stszAtom.data, keptSamples);
    const { stsc: newStsc, chunkOffsetAtom: newChunkAtom, maxEndByte } = trimStscAndChunkOffsets(
      stscAtom.data,
      chunkAtom,
      keptSamples,
      sampleSizes
    );
    if (maxEndByte > globalMaxEndByte) globalMaxEndByte = maxEndByte;

    const newStblChildren = stblChildren.map((sc) => {
      if (sc.type === 'stts') return newStts;
      if (sc.type === 'stsz') return newStsz;
      if (sc.type === 'stsc') return newStsc;
      if (sc.type === 'stco' || sc.type === 'co64') return newChunkAtom;
      if (sc.type === 'stss') return trimStss(sc.data, keptSamples);
      if (sc.type === 'ctts') return trimCtts(sc.data, keptSamples);
      return sc.data;
    });
    const newStbl = makeAtom('stbl', concatBytes(...newStblChildren));

    const newMinfChildren = minfChildren.map((mc) => (mc.type === 'stbl' ? newStbl : mc.data));
    const newMinf = makeAtom('minf', concatBytes(...newMinfChildren));

    const newMdhd = updateTimescaleDuration(mdhdAtom.data, actualMediaDur);
    const newMdiaChildren = mdiaChildren.map((mc) => {
      if (mc.type === 'mdhd') return newMdhd;
      if (mc.type === 'minf') return newMinf;
      return mc.data;
    });
    const newMdia = makeAtom('mdia', concatBytes(...newMdiaChildren));

    const newTrackMovieDur = Math.round((actualMediaDur / mdhdTimescale) * mvhdTimescale);
    if (newTrackMovieDur > maxTrackMovieDur) maxTrackMovieDur = newTrackMovieDur;

    const newTrakChildren = trakChildren.map((tc) => {
      if (tc.type === 'tkhd') return updateTkhdDuration(tc.data, newTrackMovieDur);
      if (tc.type === 'mdia') return newMdia;
      if (tc.type === 'edts') {
        const edtsChildren = parseAtoms(tc.data, tc.headerSize, tc.data.length);
        const updatedEdts = edtsChildren.map((ec) =>
          ec.type === 'elst' ? clampElstDuration(ec.data, newTrackMovieDur) : ec.data
        );
        return makeAtom('edts', concatBytes(...updatedEdts));
      }
      return tc.data;
    });

    return makeAtom('trak', concatBytes(...newTrakChildren));
  });

  // Update mvhd duration
  const finalMoovChildren = newMoovChildren.map((buf, idx) => {
    if (moovChildren[idx].type === 'mvhd') {
      return updateTimescaleDuration(buf, maxTrackMovieDur || mvhdDuration);
    }
    return buf;
  });

  const newMoov = makeAtom('moov', concatBytes(...finalMoovChildren));

  // Trim mdat payload if globalMaxEndByte falls inside mdat
  const mdatIdx = topAtoms.findIndex((a) => a.type === 'mdat');
  const outputAtoms = topAtoms.map((atom, idx) => {
    if (idx === moovIdx) return newMoov;
    if (
      idx === mdatIdx &&
      globalMaxEndByte > atom.offset + atom.headerSize &&
      globalMaxEndByte < atom.offset + atom.size
    ) {
      const keepPayloadLen = globalMaxEndByte - (atom.offset + atom.headerSize);
      return makeAtom('mdat', atom.data.slice(atom.headerSize, atom.headerSize + keepPayloadLen));
    }
    return atom.data;
  });

  // Compute exact delta for mdat payload start so stco/co64 offsets stay 100% accurate
  if (mdatIdx !== -1) {
    const oldMdat = topAtoms[mdatIdx];
    const oldMdatPayloadStart = oldMdat.offset + oldMdat.headerSize;
    let newMdatStart = 0;
    for (let i = 0; i < mdatIdx; i++) {
      newMdatStart += outputAtoms[i].length;
    }
    const newMdatHeaderSize =
      outputAtoms[mdatIdx] === oldMdat.data ? oldMdat.headerSize : 8;
    const newMdatPayloadStart = newMdatStart + newMdatHeaderSize;
    const delta = newMdatPayloadStart - oldMdatPayloadStart;
    if (delta !== 0) {
      shiftChunkOffsetsInPlace(newMoov, 8, newMoov.length, delta);
    }
  }

  const finalDuration = maxTrackMovieDur > 0 ? maxTrackMovieDur / mvhdTimescale : originalDuration;
  return {
    bytes: concatBytes(...outputAtoms),
    originalDuration,
    duration: finalDuration,
    trimmed: true,
  };
}

/**
 * Read total video duration in seconds from MP4/MOV `moov/mvhd`.
 */
export function getVideoDuration(videoBytes: Uint8Array): number {
  const topAtoms = parseAtoms(videoBytes);
  const moovAtom = topAtoms.find((a) => a.type === 'moov');
  if (!moovAtom) return 0;
  const moovChildren = parseAtoms(moovAtom.data, moovAtom.headerSize, moovAtom.data.length);
  const mvhdAtom = moovChildren.find((c) => c.type === 'mvhd');
  if (!mvhdAtom) return 0;
  const { timescale, duration } = readTimescaleAndDuration(mvhdAtom.data);
  return timescale > 0 ? duration / timescale : 0;
}

function expandStts(sttsData: Uint8Array): number[] {
  const view = new DataView(sttsData.buffer, sttsData.byteOffset, sttsData.byteLength);
  const entryCount = view.getUint32(12, false);
  const deltas: number[] = [];
  for (let i = 0; i < entryCount; i++) {
    const pos = 16 + i * 8;
    if (pos + 8 > sttsData.length) break;
    const count = view.getUint32(pos, false);
    const delta = view.getUint32(pos + 4, false);
    for (let j = 0; j < count; j++) deltas.push(delta);
  }
  return deltas;
}

function buildSttsFromDeltas(versionFlags: number, deltas: number[]): Uint8Array {
  const runs: Array<{ count: number; delta: number }> = [];
  for (const d of deltas) {
    const prev = runs[runs.length - 1];
    if (prev && prev.delta === d) prev.count++;
    else runs.push({ count: 1, delta: d });
  }
  const payload = new Uint8Array(8 + runs.length * 8);
  const view = new DataView(payload.buffer);
  view.setUint32(0, versionFlags, false);
  view.setUint32(4, runs.length, false);
  for (let i = 0; i < runs.length; i++) {
    view.setUint32(8 + i * 8, runs[i].count, false);
    view.setUint32(12 + i * 8, runs[i].delta, false);
  }
  return makeAtom('stts', payload);
}

function sliceCttsRange(cttsData: Uint8Array, firstIdx0: number, count: number): Uint8Array {
  const view = new DataView(cttsData.buffer, cttsData.byteOffset, cttsData.byteLength);
  const entryCount = view.getUint32(12, false);
  const offsets: number[] = [];
  for (let i = 0; i < entryCount; i++) {
    const pos = 16 + i * 8;
    if (pos + 8 > cttsData.length) break;
    const c = view.getUint32(pos, false);
    const off = view.getUint32(pos + 4, false);
    for (let j = 0; j < c; j++) offsets.push(off);
  }
  const sliced = offsets.slice(firstIdx0, firstIdx0 + count);
  const runs: Array<{ count: number; offset: number }> = [];
  for (const o of sliced) {
    const prev = runs[runs.length - 1];
    if (prev && prev.offset === o) prev.count++;
    else runs.push({ count: 1, offset: o });
  }
  const payload = new Uint8Array(8 + runs.length * 8);
  const outView = new DataView(payload.buffer);
  outView.setUint32(0, view.getUint32(8, false), false);
  outView.setUint32(4, runs.length, false);
  for (let i = 0; i < runs.length; i++) {
    outView.setUint32(8 + i * 8, runs[i].count, false);
    outView.setUint32(12 + i * 8, runs[i].offset, false);
  }
  return makeAtom('ctts', payload);
}

function readStssSamples(stssData: Uint8Array): number[] {
  const view = new DataView(stssData.buffer, stssData.byteOffset, stssData.byteLength);
  const count = view.getUint32(12, false);
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const pos = 16 + i * 4;
    if (pos + 4 > stssData.length) break;
    out.push(view.getUint32(pos, false)); // 1-based
  }
  return out;
}

function readAllSampleSizes(stszData: Uint8Array): { fixedSize: number; sizes: number[] } {
  const view = new DataView(stszData.buffer, stszData.byteOffset, stszData.byteLength);
  const fixedSize = view.getUint32(12, false);
  const count = view.getUint32(16, false);
  const sizes: number[] = [];
  if (fixedSize > 0) {
    for (let i = 0; i < count; i++) sizes.push(fixedSize);
  } else {
    for (let i = 0; i < count; i++) {
      const pos = 20 + i * 4;
      sizes.push(pos + 4 <= stszData.length ? view.getUint32(pos, false) : 0);
    }
  }
  return { fixedSize, sizes };
}

function computeAllSampleOffsets(stscData: Uint8Array, chunkAtom: Atom, sizes: number[]): number[] {
  const stscView = new DataView(stscData.buffer, stscData.byteOffset, stscData.byteLength);
  const stscCount = stscView.getUint32(12, false);
  const runs: Array<{ firstChunk: number; samplesPerChunk: number }> = [];
  for (let i = 0; i < stscCount; i++) {
    const pos = 16 + i * 12;
    if (pos + 12 > stscData.length) break;
    runs.push({
      firstChunk: stscView.getUint32(pos, false),
      samplesPerChunk: stscView.getUint32(pos + 4, false),
    });
  }

  const chunkView = new DataView(chunkAtom.data.buffer, chunkAtom.data.byteOffset, chunkAtom.data.byteLength);
  const is64 = chunkAtom.type === 'co64';
  const totalChunks = chunkView.getUint32(12, false);
  const chunkOffsets: number[] = [];
  for (let i = 0; i < totalChunks; i++) {
    chunkOffsets.push(is64 ? readUint64BE(chunkView, 16 + i * 8) : chunkView.getUint32(16 + i * 4, false));
  }

  const sampleOffsets: number[] = [];
  let sampleIdx = 0;
  for (let chunkNum = 1; chunkNum <= totalChunks && sampleIdx < sizes.length; chunkNum++) {
    let run = runs[0];
    for (let r = 0; r < runs.length; r++) {
      if (runs[r].firstChunk <= chunkNum) run = runs[r];
      else break;
    }
    if (!run) break;
    let curOff = chunkOffsets[chunkNum - 1];
    for (let s = 0; s < run.samplesPerChunk && sampleIdx < sizes.length; s++) {
      sampleOffsets.push(curOff);
      curOff += sizes[sampleIdx];
      sampleIdx++;
    }
  }
  return sampleOffsets;
}

/**
 * Losslessly slice an MP4/MOV video to `[startSec, endSec]` by snapping the start to the
 * nearest keyframe (sync sample in `stss`), rebuilding compact sample tables, and packing
 * only the kept samples into a fast-start (`ftyp` + `moov` + `mdat`) MP4.
 */
export function sliceVideoSegment(
  videoBytes: Uint8Array,
  startSec: number,
  endSec: number
): Uint8Array {
  if (startSec <= 0.05) {
    return trimVideoFront(videoBytes, Math.max(0.5, endSec)).bytes;
  }

  const topAtoms = parseAtoms(videoBytes);
  const ftypAtom = topAtoms.find((a) => a.type === 'ftyp');
  const moovAtom = topAtoms.find((a) => a.type === 'moov');
  if (!moovAtom) {
    throw new Error('Invalid video file: missing MP4/MOV moov atom');
  }

  const moovChildren = parseAtoms(moovAtom.data, moovAtom.headerSize, moovAtom.data.length);
  const mvhdAtom = moovChildren.find((c) => c.type === 'mvhd');
  if (!mvhdAtom) return videoBytes;
  const { timescale: mvhdTimescale } = readTimescaleAndDuration(mvhdAtom.data);
  if (mvhdTimescale <= 0) return videoBytes;

  // Step 1: Determine keyframe-aligned start time from the primary video track (with stss)
  let alignedStartSec = Math.max(0, startSec);
  for (const child of moovChildren) {
    if (child.type !== 'trak') continue;
    const trakChildren = parseAtoms(child.data, child.headerSize, child.data.length);
    const mdiaAtom = trakChildren.find((c) => c.type === 'mdia');
    if (!mdiaAtom) continue;
    const mdiaChildren = parseAtoms(mdiaAtom.data, mdiaAtom.headerSize, mdiaAtom.data.length);
    const mdhdAtom = mdiaChildren.find((c) => c.type === 'mdhd');
    const minfAtom = mdiaChildren.find((c) => c.type === 'minf');
    if (!mdhdAtom || !minfAtom) continue;
    const minfChildren = parseAtoms(minfAtom.data, minfAtom.headerSize, minfAtom.data.length);
    const stblAtom = minfChildren.find((c) => c.type === 'stbl');
    if (!stblAtom) continue;
    const stblChildren = parseAtoms(stblAtom.data, stblAtom.headerSize, stblAtom.data.length);
    const sttsAtom = stblChildren.find((c) => c.type === 'stts');
    const stssAtom = stblChildren.find((c) => c.type === 'stss');
    if (!sttsAtom || !stssAtom) continue;

    const { timescale } = readTimescaleAndDuration(mdhdAtom.data);
    if (timescale <= 0) continue;
    const deltas = expandStts(sttsAtom.data);
    const targetStartTicks = Math.floor(startSec * timescale);
    let acc = 0;
    let startIdx1 = 1;
    for (let i = 0; i < deltas.length; i++) {
      if (acc >= targetStartTicks) {
        startIdx1 = i + 1;
        break;
      }
      acc += deltas[i];
      startIdx1 = i + 1;
    }

    const syncSamples = readStssSamples(stssAtom.data);
    let keySample1 = 1;
    for (const s of syncSamples) {
      if (s <= startIdx1) keySample1 = s;
      else break;
    }

    let keyTicks = 0;
    for (let i = 0; i < keySample1 - 1 && i < deltas.length; i++) {
      keyTicks += deltas[i];
    }
    alignedStartSec = keyTicks / timescale;
    break;
  }

  const mdatChunks: Uint8Array[] = [];
  let currentMdatOffset = 0;
  let maxTrackMovieDur = 0;

  const newMoovChildren = moovChildren.map((child) => {
    if (child.type !== 'trak') return child.data;

    const trakChildren = parseAtoms(child.data, child.headerSize, child.data.length);
    const mdiaAtom = trakChildren.find((c) => c.type === 'mdia');
    if (!mdiaAtom) return child.data;
    const mdiaChildren = parseAtoms(mdiaAtom.data, mdiaAtom.headerSize, mdiaAtom.data.length);
    const mdhdAtom = mdiaChildren.find((c) => c.type === 'mdhd');
    const minfAtom = mdiaChildren.find((c) => c.type === 'minf');
    if (!mdhdAtom || !minfAtom) return child.data;

    const { timescale: mdhdTimescale } = readTimescaleAndDuration(mdhdAtom.data);
    if (mdhdTimescale <= 0) return child.data;

    const minfChildren = parseAtoms(minfAtom.data, minfAtom.headerSize, minfAtom.data.length);
    const stblAtom = minfChildren.find((c) => c.type === 'stbl');
    if (!stblAtom) return child.data;
    const stblChildren = parseAtoms(stblAtom.data, stblAtom.headerSize, stblAtom.data.length);
    const sttsAtom = stblChildren.find((c) => c.type === 'stts');
    const stszAtom = stblChildren.find((c) => c.type === 'stsz');
    const stscAtom = stblChildren.find((c) => c.type === 'stsc');
    const chunkAtom = stblChildren.find((c) => c.type === 'stco' || c.type === 'co64');
    if (!sttsAtom || !stszAtom || !stscAtom || !chunkAtom) return child.data;

    const deltas = expandStts(sttsAtom.data);
    const startTicks = Math.floor(alignedStartSec * mdhdTimescale);
    const endTicks = Math.ceil(endSec * mdhdTimescale);

    let acc = 0;
    let firstIdx0 = 0;
    let foundStart = false;
    let lastIdx0 = deltas.length - 1;
    for (let i = 0; i < deltas.length; i++) {
      if (!foundStart && acc >= startTicks) {
        firstIdx0 = i;
        foundStart = true;
      }
      acc += deltas[i];
      if (foundStart && acc >= endTicks) {
        lastIdx0 = i;
        break;
      }
    }
    if (!foundStart) {
      firstIdx0 = Math.max(0, deltas.length - 1);
      lastIdx0 = firstIdx0;
    }

    const keptDeltas = deltas.slice(firstIdx0, lastIdx0 + 1);
    const keptCount = keptDeltas.length;
    const actualMediaDur = keptDeltas.reduce((s, d) => s + d, 0);

    const { fixedSize, sizes } = readAllSampleSizes(stszAtom.data);
    const allOffsets = computeAllSampleOffsets(stscAtom.data, chunkAtom, sizes);

    const keptSizes = sizes.slice(firstIdx0, firstIdx0 + keptCount);
    const newSampleRelOffsets: number[] = [];

    for (let i = 0; i < keptCount; i++) {
      const srcIdx = firstIdx0 + i;
      const srcOff = allOffsets[srcIdx] ?? 0;
      const sz = keptSizes[i] ?? 0;
      newSampleRelOffsets.push(currentMdatOffset);
      if (sz > 0 && srcOff + sz <= videoBytes.length) {
        mdatChunks.push(videoBytes.subarray(srcOff, srcOff + sz));
        currentMdatOffset += sz;
      }
    }

    // Build stts
    const sttsView = new DataView(sttsAtom.data.buffer, sttsAtom.data.byteOffset, sttsAtom.data.byteLength);
    const newStts = buildSttsFromDeltas(sttsView.getUint32(8, false), keptDeltas);

    // Build stsz
    const stszView = new DataView(stszAtom.data.buffer, stszAtom.data.byteOffset, stszAtom.data.byteLength);
    let newStsz: Uint8Array;
    if (fixedSize > 0) {
      const p = new Uint8Array(12);
      const pv = new DataView(p.buffer);
      pv.setUint32(0, stszView.getUint32(8, false), false);
      pv.setUint32(4, fixedSize, false);
      pv.setUint32(8, keptCount, false);
      newStsz = makeAtom('stsz', p);
    } else {
      const p = new Uint8Array(12 + keptCount * 4);
      const pv = new DataView(p.buffer);
      pv.setUint32(0, stszView.getUint32(8, false), false);
      pv.setUint32(4, 0, false);
      pv.setUint32(8, keptCount, false);
      for (let i = 0; i < keptCount; i++) pv.setUint32(12 + i * 4, keptSizes[i], false);
      newStsz = makeAtom('stsz', p);
    }

    // Build stsc (1 sample per chunk -> 1 compact entry)
    const stscPayload = new Uint8Array(20);
    const stscOutView = new DataView(stscPayload.buffer);
    stscOutView.setUint32(0, 0, false);
    stscOutView.setUint32(4, 1, false);
    stscOutView.setUint32(8, 1, false); // first_chunk = 1
    stscOutView.setUint32(12, 1, false); // samples_per_chunk = 1
    stscOutView.setUint32(16, 1, false); // desc_idx = 1
    const newStsc = makeAtom('stsc', stscPayload);

    // Build stco (relative to mdat payload start; shifted below once moov size is finalized)
    const stcoPayload = new Uint8Array(8 + keptCount * 4);
    const stcoOutView = new DataView(stcoPayload.buffer);
    stcoOutView.setUint32(0, 0, false);
    stcoOutView.setUint32(4, keptCount, false);
    for (let i = 0; i < keptCount; i++) {
      stcoOutView.setUint32(8 + i * 4, newSampleRelOffsets[i], false);
    }
    const newStco = makeAtom('stco', stcoPayload);

    const newStblChildren = stblChildren.map((sc) => {
      if (sc.type === 'stts') return newStts;
      if (sc.type === 'stsz') return newStsz;
      if (sc.type === 'stsc') return newStsc;
      if (sc.type === 'stco' || sc.type === 'co64') return newStco;
      if (sc.type === 'ctts') return sliceCttsRange(sc.data, firstIdx0, keptCount);
      if (sc.type === 'stss') {
        const origSync = readStssSamples(sc.data);
        const rebased = origSync
          .filter((s) => s >= firstIdx0 + 1 && s <= firstIdx0 + keptCount)
          .map((s) => s - firstIdx0);
        if (rebased.length === 0 || rebased[0] !== 1) rebased.unshift(1);
        const p = new Uint8Array(8 + rebased.length * 4);
        const pv = new DataView(p.buffer);
        pv.setUint32(0, 0, false);
        pv.setUint32(4, rebased.length, false);
        for (let i = 0; i < rebased.length; i++) pv.setUint32(8 + i * 4, rebased[i], false);
        return makeAtom('stss', p);
      }
      return sc.data;
    });

    const newStbl = makeAtom('stbl', concatBytes(...newStblChildren));
    const newMinf = makeAtom('minf', concatBytes(...minfChildren.map((mc) => (mc.type === 'stbl' ? newStbl : mc.data))));
    const newMdhd = updateTimescaleDuration(mdhdAtom.data, actualMediaDur);
    const newMdia = makeAtom(
      'mdia',
      concatBytes(...mdiaChildren.map((mc) => (mc.type === 'mdhd' ? newMdhd : mc.type === 'minf' ? newMinf : mc.data)))
    );

    const newTrackMovieDur = Math.round((actualMediaDur / mdhdTimescale) * mvhdTimescale);
    if (newTrackMovieDur > maxTrackMovieDur) maxTrackMovieDur = newTrackMovieDur;

    // Drop old edts so playback starts cleanly at sample 0 of the new slice
    const newTrakChildren = trakChildren
      .filter((tc) => tc.type !== 'edts')
      .map((tc) => {
        if (tc.type === 'tkhd') return updateTkhdDuration(tc.data, newTrackMovieDur);
        if (tc.type === 'mdia') return newMdia;
        return tc.data;
      });

    return makeAtom('trak', concatBytes(...newTrakChildren));
  });

  const finalMoovChildren = newMoovChildren.map((buf, idx) =>
    moovChildren[idx].type === 'mvhd' ? updateTimescaleDuration(buf, maxTrackMovieDur) : buf
  );
  const newMoov = makeAtom('moov', concatBytes(...finalMoovChildren));

  const ftypBytes =
    ftypAtom?.data ??
    makeAtom('ftyp', new Uint8Array([0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31]));

  const mdatPayloadStart = ftypBytes.length + newMoov.length + 8;
  shiftChunkOffsetsInPlace(newMoov, 8, newMoov.length, mdatPayloadStart);

  const newMdat = makeAtom('mdat', concatBytes(...mdatChunks));
  return concatBytes(ftypBytes, newMoov, newMdat);
}
