import './styles.css';
import JSZip from 'jszip';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import {
  createAndroidMotionPhoto,
  createHuaweiLivePhoto,
  createIosLivePhotoJpeg,
  extractEmbeddedVideoFromMotionPhoto,
  isJpeg,
} from './core/jpeg';
import { generateContentIdentifier, synthesizeLivePhotoZip } from './core/livephoto';
import { createIosLivePhotoMov, trimVideoFront } from './core/mov';
import { mountSlicerUI } from './slicerUI';
import { fileToJpegBytes } from './utils/imageConverter';

interface GallerySaverPlugin {
  getDeviceInfo(): Promise<{
    brand: string;
    manufacturer: string;
    isHarmonyOS: boolean;
    isHuawei: boolean;
  }>;
  ensureStoragePermission(): Promise<{ granted: boolean }>;
  openAppSettings(): Promise<void>;
  writeBinaryChunk(options: {
    filename: string;
    base64: string;
    directory: 'cache' | 'documents';
    reset: boolean;
  }): Promise<{ uri: string }>;
  saveZipToDownloads(options: { uri: string; filename: string }): Promise<{ path: string }>;
  saveMotionPhoto(options: { uri: string; filename: string }): Promise<{ path: string }>;
  saveIosLivePhoto(options: { imageUri: string; videoUri: string }): Promise<{ saved: boolean }>;
}

const GallerySaver = registerPlugin<GallerySaverPlugin>('GallerySaver');

type DevicePlatform = 'harmony' | 'android' | 'ios' | 'macos' | 'windows' | 'linux';

let detectedHarmonyNative = false;

function detectDevicePlatform(): DevicePlatform {
  const ua = navigator.userAgent.toLowerCase();
  if (detectedHarmonyNative || /harmonyos|hmscore|huawei|honor|hmsbrowser/.test(ua)) {
    return 'harmony';
  }
  const capPlatform = Capacitor.getPlatform();
  if (capPlatform === 'android') return 'android';
  if (capPlatform === 'ios') return 'ios';

  if (/android/.test(ua)) return 'android';
  if (/iphone|ipad|ipod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) {
    return 'ios';
  }
  if (/mac os|macintosh/.test(ua)) return 'macos';
  if (/win/.test(ua)) return 'windows';
  return 'linux';
}

function getSaveButtonLabel(platform: DevicePlatform): string {
  switch (platform) {
    case 'harmony':
      return '💾 保存到图库（鸿蒙 / 华为动态照片）';
    case 'android':
      return '💾 保存到相册（Android 动态照片）';
    case 'ios':
      return '💾 保存到照片（iOS 实况照片）';
    case 'macos':
      return '💾 保存实况文件（macOS / iOS）';
    default:
      return '💾 保存动态照片（JPG）';
  }
}

interface AppState {
  imageFile: File | null;
  videoFileName: string | null;
  rawVideoBytes: Uint8Array | null;
  processedVideoBytes: Uint8Array | null;
  extractedFromLivePhoto: boolean;
  originalDuration: number;
  trimmedDuration: number;
  wasTrimmed: boolean;
  maxDuration: number; // 0 = no trim
  imageUrl: string | null;
  videoUrl: string | null;
  isPlaying: boolean;
  busy: boolean;
}

const state: AppState = {
  imageFile: null,
  videoFileName: null,
  rawVideoBytes: null,
  processedVideoBytes: null,
  extractedFromLivePhoto: false,
  originalDuration: 0,
  trimmedDuration: 0,
  wasTrimmed: false,
  maxDuration: 3,
  imageUrl: null,
  videoUrl: null,
  isPlaying: false,
  busy: false,
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = reader.result as string;
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

const CHUNK_SIZE_BYTES = 2 * 1024 * 1024; // 2 MB chunks to keep Android Java heap < 6 MB

function isPermissionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: string })?.code ?? '';
  return (
    code === 'PERMISSION_DENIED' ||
    /EACCES|Permission denied|permission/i.test(msg)
  );
}

function showPermissionModal(reason: string): void {
  const existing = document.getElementById('perm-modal-backdrop');
  if (existing) existing.remove();

  const backdrop = document.createElement('div');
  backdrop.id = 'perm-modal-backdrop';
  backdrop.className = 'perm-modal-backdrop';
  backdrop.innerHTML = `
    <div class="perm-modal" role="dialog" aria-modal="true">
      <h3>⚠️ 需要存储 / 相册权限</h3>
      <p>${reason}</p>
      <div class="perm-modal-actions">
        <button type="button" class="btn-secondary" id="perm-cancel-btn">暂不开启</button>
        <button type="button" class="btn-primary" id="perm-open-settings-btn" style="padding:9px 18px;font-size:0.86rem">前往设置开启</button>
      </div>
    </div>
  `;
  document.body.appendChild(backdrop);

  backdrop.querySelector('#perm-cancel-btn')?.addEventListener('click', () => backdrop.remove());
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) backdrop.remove();
  });
  backdrop.querySelector('#perm-open-settings-btn')?.addEventListener('click', async () => {
    backdrop.remove();
    if (Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android') {
      await GallerySaver.openAppSettings().catch(() => {});
    }
  });
}

async function ensureNativePermissionOrPrompt(actionLabel: string): Promise<boolean> {
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') {
    return true;
  }
  try {
    const res = await GallerySaver.ensureStoragePermission();
    if (!res.granted) {
      showPermissionModal(
        `「${actionLabel}」需要访问设备存储 / 相册权限。请点击下方「前往设置开启」，在应用权限中打开「存储 / 媒体和文件」权限后重试。`
      );
      return false;
    }
    return true;
  } catch {
    return true;
  }
}

async function writeBlobNative(
  blob: Blob,
  filename: string,
  directory: 'cache' | 'documents'
): Promise<string> {
  if (Capacitor.getPlatform() === 'android') {
    let uri = '';
    const total = blob.size;
    for (let offset = 0; offset < total; offset += CHUNK_SIZE_BYTES) {
      const chunk = blob.slice(offset, Math.min(offset + CHUNK_SIZE_BYTES, total));
      const base64 = await blobToBase64(chunk);
      const res = await GallerySaver.writeBinaryChunk({
        filename,
        base64,
        directory: 'cache',
        reset: offset === 0,
      });
      uri = res.uri;
    }
    return uri;
  }

  const base64 = await blobToBase64(blob);
  const saved = await Filesystem.writeFile({
    path: filename,
    data: base64,
    directory: directory === 'documents' ? Directory.Documents : Directory.Cache,
  });
  return saved.uri;
}

async function exportZipFile(blob: Blob, filename: string): Promise<string> {
  if (Capacitor.isNativePlatform()) {
    const ok = await ensureNativePermissionOrPrompt('导出文件');
    if (!ok) {
      throw new Error('未授予存储权限，请先在系统设置中开启');
    }

    try {
      if (Capacitor.getPlatform() === 'android') {
        const cacheUri = await writeBlobNative(blob, filename, 'cache');
        const saved = await GallerySaver.saveZipToDownloads({ uri: cacheUri, filename });
        try {
          await Share.share({
            title: filename,
            url: cacheUri,
            dialogTitle: '导出 Live Photo ZIP',
          });
        } catch {
          // User dismissed share sheet; ZIP is already saved to Download/LivePhotoStudio
        }
        await Filesystem.deleteFile({ path: filename, directory: Directory.Cache }).catch(() => {});
        return saved.path;
      }

      const uri = await writeBlobNative(blob, filename, 'documents');
      try {
        await Share.share({
          title: filename,
          url: uri,
          dialogTitle: '导出 Live Photo ZIP',
        });
      } catch {
        // User dismissed share sheet; file is still saved in Documents
      }
      return `Documents/${filename}`;
    } catch (err) {
      if (isPermissionError(err)) {
        showPermissionModal(
          '导出文件时被系统拒绝（权限不足）。请点击下方「前往设置开启」，为 LivePhoto Studio 开启「存储 / 文件和媒体」权限后重试。'
        );
      }
      throw err;
    }
  }

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  return filename;
}

function render(): void {
  const app = document.querySelector<HTMLDivElement>('#app');
  if (!app) return;

  app.innerHTML = `
    <div class="container">
      <header class="header">
        <div class="brand">
          <div class="brand-icon">◎</div>
          <div>
            <h1>LivePhoto Studio</h1>
            <p>纯本地合成 iOS Live Photo &amp; Android Motion Photo</p>
          </div>
        </div>
        <div class="badges">
          <span class="badge">v1.2.5</span>
          <span class="badge">iOS JPG + MOV</span>
          <span class="badge">Android / 鸿蒙动态照片</span>
          <span class="badge">ZIP 分类导出</span>
        </div>
      </header>

      <nav class="mode-tabs" role="tablist">
        <button id="tab-single" class="mode-tab active" type="button">🖼️ 单张实况合成</button>
        <button id="tab-slicer" class="mode-tab" type="button">✂️ 实况切片（视频切多张）</button>
      </nav>

      <div id="panel-slicer" style="display:none"></div>

      <div id="panel-single">
      <div class="grid">
        <section class="card">
          <div class="card-title">
            <span>1. 选择实况首图（封面）</span>
          </div>
          <label class="dropzone" id="image-dropzone">
            <input type="file" id="image-input" accept="image/*" />
            <div class="dropzone-icon">🖼️</div>
            <div class="dropzone-text">点击或拖拽图片到此处</div>
            <div class="dropzone-hint">支持 JPG / PNG / WebP（自动转为标准 JPEG）</div>
            <div class="file-pill" id="image-pill" style="display:none"></div>
          </label>
        </section>

        <section class="card">
          <div class="card-title">
            <span>2. 选择播放视频 / 实况照片</span>
          </div>
          <label class="dropzone" id="video-dropzone">
            <input type="file" id="video-input" accept="video/*" />
            <div class="dropzone-icon">🎬</div>
            <div class="dropzone-text">点击或拖拽视频到此处</div>
            <div class="dropzone-hint">支持 MP4 / MOV（超长将自动截取前段）</div>
            <div class="file-pill" id="video-pill" style="display:none"></div>
          </label>
          <label class="extract-livephoto-btn">
            <input type="file" id="livephoto-video-input" accept="image/*" />
            <span>📷 从相册选择实况照片（提取内嵌视频）</span>
          </label>
          <label class="extract-livephoto-btn">
            <input type="file" id="raw-video-input" />
            <span>📁 从文件管理器选原文件（MP4 / 原始实况图，防相册压缩）</span>
          </label>
          <div class="video-meta-note" id="video-meta-note"></div>
        </section>
      </div>

      <section class="card preview-card">
        <div class="card-title">
          <span>3. 实况预览（点击画面或按钮播放）</span>
          <div class="preview-header-actions">
            <button id="play-toggle-btn" class="btn-secondary" type="button" disabled>▶ 播放预览</button>
          </div>
        </div>
        <div class="preview-stage" id="preview-stage">
          <div class="live-badge" id="live-badge" style="display:none">
            <span class="live-dot"></span> LIVE
          </div>
          <img id="preview-img" style="display:none" alt="Live Photo cover preview" />
          <video id="preview-video" playsinline webkit-playsinline="true" muted loop preload="auto" style="display:none"></video>
          <div class="preview-empty" id="preview-empty">请先选择首图或视频</div>
        </div>
        <div class="video-meta-note" id="preview-error-note"></div>
      </section>

      <section class="card">
        <div class="controls">
          <div class="name-input-wrap">
            <label for="base-name">导出文件名</label>
            <input id="base-name" class="name-input" type="text" placeholder="IMG_LIVE" value="IMG_LIVE" />
          </div>
          <div class="name-input-wrap" style="flex:0 0 auto; min-width:170px;">
            <label for="max-duration">超长自动截取</label>
            <select id="max-duration" class="duration-select">
              <option value="3" selected>前 3 秒（推荐）</option>
              <option value="5">前 5 秒</option>
              <option value="10">前 10 秒</option>
              <option value="0">不截取</option>
            </select>
          </div>
          <div class="action-buttons">
            <button id="save-gallery-btn" class="btn-save" disabled>${getSaveButtonLabel(detectDevicePlatform())}</button>
            <button id="export-btn" class="btn-primary" disabled>导出双端 ZIP</button>
          </div>
        </div>
        <div id="status-box" class="status-box"></div>
      </section>
      </div>

      <section class="card inspect-card">
        <div class="card-title">
          <span>🔍 实况格式自检（读取手机原图字节结构）</span>
          <button id="inspect-copy-btn" class="btn-secondary" type="button" style="display:none">📋 复制结果</button>
        </div>
        <label class="extract-livephoto-btn" style="margin-top:0">
          <input type="file" id="inspect-raw-input" />
          <span>📂 从文件管理器选择手机相机拍摄的原图（.jpg）进行检测</span>
        </label>
        <pre id="inspect-output" class="inspect-output"></pre>
      </section>
    </div>
  `;

  const tabSingle = document.getElementById('tab-single') as HTMLButtonElement;
  const tabSlicer = document.getElementById('tab-slicer') as HTMLButtonElement;
  const panelSingle = document.getElementById('panel-single') as HTMLDivElement;
  const panelSlicer = document.getElementById('panel-slicer') as HTMLDivElement;

  tabSingle.addEventListener('click', () => {
    tabSingle.classList.add('active');
    tabSlicer.classList.remove('active');
    panelSingle.style.display = 'block';
    panelSlicer.style.display = 'none';
  });

  tabSlicer.addEventListener('click', () => {
    tabSlicer.classList.add('active');
    tabSingle.classList.remove('active');
    panelSlicer.style.display = 'block';
    panelSingle.style.display = 'none';
  });

  mountSlicerUI(panelSlicer, {
    detectPlatform: detectDevicePlatform,
    exportZipFile,
    blobToBase64,
    writeCacheBlob: (blob, filename) => writeBlobNative(blob, filename, 'cache'),
    saveAndroidGallery: async (uri, filename) => {
      const ok = await ensureNativePermissionOrPrompt('保存到相册');
      if (!ok) throw new Error('未授予存储权限，请先在系统设置中开启');
      try {
        return await GallerySaver.saveMotionPhoto({ uri, filename });
      } catch (err) {
        if (isPermissionError(err)) {
          showPermissionModal(
            '保存到相册时被系统拒绝（权限不足）。请点击「前往设置开启」，打开「存储 / 媒体和文件」权限后重试。'
          );
        }
        throw err;
      }
    },
    saveIosGallery: (imageUri, videoUri) => GallerySaver.saveIosLivePhoto({ imageUri, videoUri }),
  });

  const imageInput = document.getElementById('image-input') as HTMLInputElement;
  const videoInput = document.getElementById('video-input') as HTMLInputElement;
  const livephotoVideoInput = document.getElementById('livephoto-video-input') as HTMLInputElement;
  const rawVideoInput = document.getElementById('raw-video-input') as HTMLInputElement;
  const imageDropzone = document.getElementById('image-dropzone') as HTMLLabelElement;
  const videoDropzone = document.getElementById('video-dropzone') as HTMLLabelElement;
  const imagePill = document.getElementById('image-pill') as HTMLDivElement;
  const videoPill = document.getElementById('video-pill') as HTMLDivElement;
  const videoMetaNote = document.getElementById('video-meta-note') as HTMLDivElement;
  const previewStage = document.getElementById('preview-stage') as HTMLDivElement;
  const previewImg = document.getElementById('preview-img') as HTMLImageElement;
  const previewVideo = document.getElementById('preview-video') as HTMLVideoElement;
  const previewEmpty = document.getElementById('preview-empty') as HTMLDivElement;
  const previewErrorNote = document.getElementById('preview-error-note') as HTMLDivElement;
  const liveBadge = document.getElementById('live-badge') as HTMLDivElement;
  const playToggleBtn = document.getElementById('play-toggle-btn') as HTMLButtonElement;
  const baseNameInput = document.getElementById('base-name') as HTMLInputElement;
  const maxDurationSelect = document.getElementById('max-duration') as HTMLSelectElement;
  const saveGalleryBtn = document.getElementById('save-gallery-btn') as HTMLButtonElement;
  const exportBtn = document.getElementById('export-btn') as HTMLButtonElement;
  const statusBox = document.getElementById('status-box') as HTMLDivElement;
  const inspectInput = document.getElementById('inspect-raw-input') as HTMLInputElement;
  const inspectOutput = document.getElementById('inspect-output') as HTMLPreElement;
  const inspectCopyBtn = document.getElementById('inspect-copy-btn') as HTMLButtonElement;

  inspectInput.addEventListener('change', async () => {
    const file = inspectInput.files?.[0];
    inspectInput.value = '';
    if (!file) return;

    const bytes = new Uint8Array(await file.arrayBuffer());
    const total = bytes.length;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    // Find embedded MP4 ftyp offset
    let mp4Start = -1;
    for (let i = 4; i <= bytes.length - 12; i++) {
      if (bytes[i] === 0x66 && bytes[i + 1] === 0x74 && bytes[i + 2] === 0x79 && bytes[i + 3] === 0x70) {
        const boxSize = view.getUint32(i - 4, false);
        if (boxSize >= 16 && boxSize <= 128) {
          mp4Start = i - 4;
          break;
        }
      }
    }

    // Parse top-level MP4 boxes starting at mp4Start to find exact end of MP4
    const mp4Boxes: string[] = [];
    let mp4End = -1;
    if (mp4Start >= 0) {
      let pos = mp4Start;
      while (pos + 8 <= total) {
        const sz = view.getUint32(pos, false);
        const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
        if (sz < 8 || pos + sz > total || !/^[\x20-\x7e]{4}$/.test(type)) break;
        mp4Boxes.push(`${type}(${sz})`);
        pos += sz;
      }
      mp4End = pos;
    }

    // Inspect last 80 bytes (ASCII printable + HEX)
    const tailLen = Math.min(80, total);
    const tail = bytes.subarray(total - tailLen);
    const tailAscii = Array.from(tail)
      .map((b) => (b >= 32 && b <= 126 ? String.fromCharCode(b) : '.'))
      .join('');
    const tailHex = Array.from(tail)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join(' ');

    // Inspect XMP snippet if any
    const headText = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(65536, total)));
    const xmpStart = headText.indexOf('<x:xmpmeta');
    const xmpEnd = xmpStart >= 0 ? headText.indexOf('</x:xmpmeta>', xmpStart) : -1;
    const xmpSnippet = xmpStart >= 0 && xmpEnd > xmpStart ? headText.slice(xmpStart, xmpEnd + 12) : '(无 XMP)';

    const report = [
      `文件名: ${file.name}`,
      `总大小: ${total} bytes`,
      `MP4 起始偏移 (ftyp): ${mp4Start}`,
      `MP4 结束偏移: ${mp4End}`,
      `纯 MP4 长度 (mp4End - mp4Start): ${mp4Start >= 0 && mp4End > mp4Start ? mp4End - mp4Start : -1}`,
      `MP4 尾部剩余字节 (total - mp4End): ${mp4End >= 0 ? total - mp4End : -1}`,
      `total - mp4Start: ${mp4Start >= 0 ? total - mp4Start : -1}`,
      `MP4 顶层 Boxes: ${mp4Boxes.join(' -> ') || '(未检测到)'}`,
      `--- 末尾 ${tailLen} 字节 ASCII ---`,
      tailAscii,
      `--- 末尾 ${tailLen} 字节 HEX ---`,
      tailHex,
      `--- 头部 XMP ---`,
      xmpSnippet,
    ].join('\n');

    inspectOutput.textContent = report;
    inspectOutput.classList.add('visible');
    inspectCopyBtn.style.display = 'inline-block';
  });

  inspectCopyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(inspectOutput.textContent || '');
      inspectCopyBtn.textContent = '✓ 已复制';
      setTimeout(() => {
        inspectCopyBtn.textContent = '📋 复制结果';
      }, 1500);
    } catch {
      inspectCopyBtn.textContent = '请手动长按复制';
    }
  });

  // Query native Android BuildEx to detect HarmonyOS / Huawei reliably
  if (Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android') {
    GallerySaver.getDeviceInfo()
      .then((info) => {
        if (info.isHarmonyOS || info.isHuawei) {
          detectedHarmonyNative = true;
          updateUI();
        }
      })
      .catch(() => {});
  }

  function stopPreview(): void {
    state.isPlaying = false;
    previewStage.classList.remove('playing');
    previewVideo.pause();
    playToggleBtn.textContent = '▶ 播放预览';
  }

  async function startPreview(): Promise<void> {
    if (!state.videoUrl) return;
    previewErrorNote.className = 'video-meta-note';
    previewErrorNote.textContent = '';

    try {
      if (previewVideo.readyState >= 1) {
        previewVideo.currentTime = 0;
      }
      state.isPlaying = true;
      previewStage.classList.add('playing');
      playToggleBtn.textContent = '⏸ 暂停预览';
      await previewVideo.play();
    } catch (err) {
      state.isPlaying = false;
      previewStage.classList.remove('playing');
      playToggleBtn.textContent = '▶ 播放预览';
      previewErrorNote.className = 'video-meta-note visible warn';
      previewErrorNote.textContent = `预览播放受限或编码不支持：${err instanceof Error ? err.message : String(err)}（仍可正常导出）`;
    }
  }

  function togglePreview(): void {
    if (!state.videoUrl) return;
    if (state.isPlaying) {
      stopPreview();
    } else {
      void startPreview();
    }
  }

  function updateUI(): void {
    if (state.imageFile) {
      imagePill.textContent = `${state.imageFile.name} (${formatBytes(state.imageFile.size)})`;
      imagePill.style.display = 'inline-block';
    }
    if (state.videoFileName && state.processedVideoBytes) {
      videoPill.textContent = `${state.videoFileName} (${formatBytes(state.processedVideoBytes.length)})`;
      videoPill.style.display = 'inline-block';
    }

    const notes: string[] = [];
    if (state.extractedFromLivePhoto) {
      notes.push('✨ 已自动从实况照片中提取内嵌视频');
    }
    if (state.wasTrimmed) {
      notes.push(
        `✂️ 原视频 ${state.originalDuration.toFixed(1)}s 超长，已无损截取前 ${state.trimmedDuration.toFixed(1)}s`
      );
    } else if (state.originalDuration > 0) {
      notes.push(`⏱ 视频时长：${state.originalDuration.toFixed(1)}s`);
    }

    if (notes.length > 0) {
      videoMetaNote.className = 'video-meta-note visible';
      videoMetaNote.textContent = notes.join(' · ');
    } else {
      videoMetaNote.className = 'video-meta-note';
      videoMetaNote.textContent = '';
    }

    const hasVideo = Boolean(state.processedVideoBytes && state.videoUrl);
    const hasImage = Boolean(state.imageFile && state.imageUrl);
    const hasBoth = hasImage && hasVideo;

    exportBtn.disabled = !hasBoth || state.busy;
    exportBtn.textContent = state.busy ? '正在处理...' : '导出双端 ZIP';
    saveGalleryBtn.disabled = !hasBoth || state.busy;
    saveGalleryBtn.textContent = state.busy ? '正在保存...' : getSaveButtonLabel(detectDevicePlatform());
    playToggleBtn.disabled = !hasVideo;

    if (hasImage && state.imageUrl) {
      previewImg.src = state.imageUrl;
      previewImg.style.display = 'block';
    } else {
      previewImg.style.display = 'none';
    }

    if (hasVideo) {
      previewVideo.style.display = 'block';
      previewStage.classList.toggle('video-only', !hasImage);
    } else {
      previewVideo.style.display = 'none';
      previewStage.classList.remove('video-only');
    }

    previewEmpty.style.display = hasImage || hasVideo ? 'none' : 'block';
    liveBadge.style.display = hasBoth ? 'inline-flex' : 'none';
  }

  function applyVideoTrimAndLoad(): void {
    if (!state.rawVideoBytes) return;
    stopPreview();
    previewErrorNote.className = 'video-meta-note';
    previewErrorNote.textContent = '';

    try {
      if (state.maxDuration > 0) {
        const trimmed = trimVideoFront(state.rawVideoBytes, state.maxDuration);
        state.processedVideoBytes = trimmed.bytes;
        state.originalDuration = trimmed.originalDuration;
        state.trimmedDuration = trimmed.duration;
        state.wasTrimmed = trimmed.trimmed;
      } else {
        const info = trimVideoFront(state.rawVideoBytes, Number.MAX_SAFE_INTEGER);
        state.processedVideoBytes = state.rawVideoBytes;
        state.originalDuration = info.originalDuration;
        state.trimmedDuration = info.originalDuration;
        state.wasTrimmed = false;
      }
    } catch {
      // Fallback if container has unusual structure: keep raw bytes
      state.processedVideoBytes = state.rawVideoBytes;
      state.originalDuration = 0;
      state.trimmedDuration = 0;
      state.wasTrimmed = false;
    }

    if (state.videoUrl) URL.revokeObjectURL(state.videoUrl);
    const videoBlob = new Blob([new Uint8Array(state.processedVideoBytes)], { type: 'video/mp4' });
    state.videoUrl = URL.createObjectURL(videoBlob);
    previewVideo.src = state.videoUrl;
    previewVideo.load();
    updateUI();
  }

  function setImageFile(file: File): void {
    if (state.imageUrl) URL.revokeObjectURL(state.imageUrl);
    state.imageFile = file;
    state.imageUrl = URL.createObjectURL(file);
    updateUI();
  }

  async function setVideoFile(file: File, source: 'video' | 'livephoto' | 'raw' = 'video'): Promise<void> {
    statusBox.className = 'status-box';
    const rawBytes = new Uint8Array(await file.arrayBuffer());

    if (isJpeg(rawBytes)) {
      const embedded = extractEmbeddedVideoFromMotionPhoto(rawBytes);
      if (!embedded) {
        statusBox.className = 'status-box visible error';
        const fileInfo = `收到：${file.name || '未知文件'}（${file.type || 'image/jpeg'}，${formatBytes(rawBytes.length)}）`;
        if (source === 'video') {
          statusBox.textContent = `❌ 系统相册返回的是封面缩略图而非视频原文件（${fileInfo}）。若为云端视频请先下载到本地，或点击「📁 从文件管理器选原文件」直接选择 MP4/MOV。`;
        } else {
          statusBox.textContent = `❌ 未在该图片中检测到内嵌视频（${fileInfo}）。提示：系统相册可能会压缩去掉实况视频，请点击「📁 从文件管理器选原文件」选取原始实况照片。`;
        }
        return;
      }
      state.rawVideoBytes = embedded;
      state.extractedFromLivePhoto = true;
      state.videoFileName = `${file.name.replace(/\.[^.]+$/, '')}_extracted.mp4`;
    } else {
      state.rawVideoBytes = rawBytes;
      state.extractedFromLivePhoto = false;
      state.videoFileName = file.name;
    }

    applyVideoTrimAndLoad();
  }

  function bindDropzone(el: HTMLElement, onFile: (file: File) => void | Promise<void>): void {
    el.addEventListener('dragover', (e) => {
      e.preventDefault();
      el.classList.add('dragover');
    });
    el.addEventListener('dragleave', () => el.classList.remove('dragover'));
    el.addEventListener('drop', (e) => {
      e.preventDefault();
      el.classList.remove('dragover');
      const file = e.dataTransfer?.files?.[0];
      if (file) void onFile(file);
    });
  }

  imageInput.addEventListener('change', () => {
    const file = imageInput.files?.[0];
    if (file) setImageFile(file);
    imageInput.value = '';
  });

  videoInput.addEventListener('change', () => {
    const file = videoInput.files?.[0];
    if (file) void setVideoFile(file, 'video');
    videoInput.value = '';
  });

  livephotoVideoInput.addEventListener('change', () => {
    const file = livephotoVideoInput.files?.[0];
    if (file) void setVideoFile(file, 'livephoto');
    livephotoVideoInput.value = '';
  });

  rawVideoInput.addEventListener('change', () => {
    const file = rawVideoInput.files?.[0];
    if (file) void setVideoFile(file, 'raw');
    rawVideoInput.value = '';
  });

  maxDurationSelect.addEventListener('change', () => {
    state.maxDuration = Number(maxDurationSelect.value) || 0;
    if (state.rawVideoBytes) {
      applyVideoTrimAndLoad();
    }
  });

  bindDropzone(imageDropzone, setImageFile);
  bindDropzone(videoDropzone, setVideoFile);

  // Reliable click-to-toggle preview (works on Android WebView, iOS WKWebView, and Desktop)
  playToggleBtn.addEventListener('click', togglePreview);
  previewStage.addEventListener('click', togglePreview);

  previewVideo.addEventListener('error', () => {
    stopPreview();
    previewErrorNote.className = 'video-meta-note visible warn';
    previewErrorNote.textContent =
      '当前设备 WebView 无法解码该视频编码（例如部分 HEVC/HDR 视频），但不影响正常合成导出。';
  });

  saveGalleryBtn.addEventListener('click', async () => {
    if (!state.imageFile || !state.processedVideoBytes || state.busy) return;
    const currentPlatform = detectDevicePlatform();
    state.busy = true;
    statusBox.className = 'status-box visible';
    statusBox.textContent = `正在根据当前机型（${currentPlatform === 'harmony' ? '鸿蒙 / 华为' : currentPlatform.toUpperCase()}）合成并保存...`;
    updateUI();

    try {
      const jpegBytes = await fileToJpegBytes(state.imageFile);
      const baseName = (baseNameInput.value.trim() || `IMG_${Date.now().toString().slice(-4)}`).replace(
        /[^a-zA-Z0-9_-]/g,
        '_'
      );

      if (currentPlatform === 'harmony' || currentPlatform === 'android') {
        const isHarmony = currentPlatform === 'harmony';
        const motionPhotoBytes = isHarmony
          ? createHuaweiLivePhoto(jpegBytes, state.processedVideoBytes)
          : createAndroidMotionPhoto(jpegBytes, state.processedVideoBytes);
        const filename = isHarmony ? `${baseName}.jpg` : `MV${baseName}.jpg`;
        const blob = new Blob([new Uint8Array(motionPhotoBytes)], { type: 'image/jpeg' });

        if (Capacitor.isNativePlatform()) {
          const ok = await ensureNativePermissionOrPrompt('保存到相册');
          if (!ok) {
            throw new Error('未授予存储权限，请先在系统设置中开启');
          }
          const tempUri = await writeBlobNative(blob, filename, 'cache');
          let res: { path: string };
          try {
            res = await GallerySaver.saveMotionPhoto({
              uri: tempUri,
              filename,
            });
          } catch (err) {
            if (isPermissionError(err)) {
              showPermissionModal(
                '保存到相册时被系统拒绝（权限不足）。请点击「前往设置开启」，打开「存储 / 媒体和文件」权限后重试。'
              );
            }
            throw err;
          }
          // Clean up temp cache file
          await Filesystem.deleteFile({ path: filename, directory: Directory.Cache }).catch(() => {});

          statusBox.className = 'status-box visible success';
          statusBox.innerHTML = `
            <div><strong>✅ 已直接保存到系统图库（${isHarmony ? '鸿蒙 / 华为动态照片' : 'Android 动态照片'}）</strong></div>
            <ul class="result-list">
              <li>🖼️ 保存位置：${res.path}（${formatBytes(motionPhotoBytes.length)}）</li>
              <li>💡 打开系统「图库 / 相册」即可直接查看并播放动态照片</li>
            </ul>
          `;
        } else {
          await exportZipFile(blob, filename);
          statusBox.className = 'status-box visible success';
          statusBox.textContent = `✅ 已保存${isHarmony ? '鸿蒙 / 华为' : 'Android '}动态照片：${filename}（${formatBytes(motionPhotoBytes.length)}）`;
        }
      } else if (currentPlatform === 'ios') {
        const contentIdentifier = generateContentIdentifier();
        const iosJpeg = createIosLivePhotoJpeg(jpegBytes, contentIdentifier);
        const iosMov = createIosLivePhotoMov(state.processedVideoBytes, contentIdentifier);

        const jpgName = `${baseName}.JPG`;
        const movName = `${baseName}.MOV`;
        const jpgBlob = new Blob([new Uint8Array(iosJpeg)], { type: 'image/jpeg' });
        const movBlob = new Blob([new Uint8Array(iosMov)], { type: 'video/quicktime' });

        if (Capacitor.isNativePlatform()) {
          const [jpgBase64, movBase64] = await Promise.all([
            blobToBase64(jpgBlob),
            blobToBase64(movBlob),
          ]);
          const [tempImg, tempVid] = await Promise.all([
            Filesystem.writeFile({ path: jpgName, data: jpgBase64, directory: Directory.Cache }),
            Filesystem.writeFile({ path: movName, data: movBase64, directory: Directory.Cache }),
          ]);
          await GallerySaver.saveIosLivePhoto({
            imageUri: tempImg.uri,
            videoUri: tempVid.uri,
          });
          await Promise.all([
            Filesystem.deleteFile({ path: jpgName, directory: Directory.Cache }).catch(() => {}),
            Filesystem.deleteFile({ path: movName, directory: Directory.Cache }).catch(() => {}),
          ]);

          statusBox.className = 'status-box visible success';
          statusBox.innerHTML = `
            <div><strong>✅ 已直接保存到 iOS「照片」实况相册</strong></div>
            <ul class="result-list">
              <li>🖼️ ${jpgName}（${formatBytes(iosJpeg.length)}）+ 🎬 ${movName}（${formatBytes(iosMov.length)}）</li>
              <li>💡 打开 iPhone/iPad「照片」App 即可直接长按播放实况照片</li>
            </ul>
          `;
        } else {
          // iOS Safari cancels the first download if two <a download> clicks fire simultaneously.
          // Bundle both files into a single ZIP for reliable 1-click download, plus individual links.
          const iosZip = new JSZip();
          iosZip.file(jpgName, iosJpeg);
          iosZip.file(movName, iosMov);
          const iosZipBlob = await iosZip.generateAsync({ type: 'blob', compression: 'STORE' });
          const iosZipName = `${baseName}_iOS_LivePhoto.zip`;
          await exportZipFile(iosZipBlob, iosZipName);

          const jpgUrl = URL.createObjectURL(jpgBlob);
          const movUrl = URL.createObjectURL(movBlob);

          statusBox.className = 'status-box visible success';
          statusBox.innerHTML = `
            <div><strong>✅ 已打包下载 iOS 实况文件：${iosZipName}</strong>（ContentIdentifier: <code>${contentIdentifier}</code>）</div>
            <ul class="result-list">
              <li>🖼️ ${jpgName} — ${formatBytes(iosJpeg.length)}</li>
              <li>🎬 ${movName} — ${formatBytes(iosMov.length)}</li>
            </ul>
            <div class="download-links">
              <a class="download-link-btn" href="${jpgUrl}" download="${jpgName}">📥 单独下载 ${jpgName}</a>
              <a class="download-link-btn" href="${movUrl}" download="${movName}">📥 单独下载 ${movName}</a>
            </div>
          `;
        }
      } else if (currentPlatform === 'macos') {
        const contentIdentifier = generateContentIdentifier();
        const iosJpeg = createIosLivePhotoJpeg(jpegBytes, contentIdentifier);
        const iosMov = createIosLivePhotoMov(state.processedVideoBytes, contentIdentifier);

        const jpgName = `${baseName}.JPG`;
        const movName = `${baseName}.MOV`;
        const jpgBlob = new Blob([new Uint8Array(iosJpeg)], { type: 'image/jpeg' });
        const movBlob = new Blob([new Uint8Array(iosMov)], { type: 'video/quicktime' });

        const iosZip = new JSZip();
        iosZip.file(jpgName, iosJpeg);
        iosZip.file(movName, iosMov);
        const iosZipBlob = await iosZip.generateAsync({ type: 'blob', compression: 'STORE' });
        const iosZipName = `${baseName}_iOS_LivePhoto.zip`;
        await exportZipFile(iosZipBlob, iosZipName);

        const jpgUrl = URL.createObjectURL(jpgBlob);
        const movUrl = URL.createObjectURL(movBlob);

        statusBox.className = 'status-box visible success';
        statusBox.innerHTML = `
          <div><strong>✅ 已打包下载 iOS 实况文件：${iosZipName}</strong>（ContentIdentifier: <code>${contentIdentifier}</code>）</div>
          <ul class="result-list">
            <li>🖼️ ${jpgName} — ${formatBytes(iosJpeg.length)}</li>
            <li>🎬 ${movName} — ${formatBytes(iosMov.length)}</li>
            <li>💡 解压后将两个文件同时拖入 Mac「照片」App 即可合并为实况照片</li>
          </ul>
          <div class="download-links">
            <a class="download-link-btn" href="${jpgUrl}" download="${jpgName}">📥 单独下载 ${jpgName}</a>
            <a class="download-link-btn" href="${movUrl}" download="${movName}">📥 单独下载 ${movName}</a>
          </div>
        `;
      } else {
        const motionPhotoBytes = createAndroidMotionPhoto(jpegBytes, state.processedVideoBytes);
        const filename = `MV${baseName}.jpg`;
        const blob = new Blob([new Uint8Array(motionPhotoBytes)], { type: 'image/jpeg' });
        await exportZipFile(blob, filename);

        statusBox.className = 'status-box visible success';
        statusBox.textContent = `✅ 已保存动态照片：${filename}（${formatBytes(motionPhotoBytes.length)}）`;
      }
    } catch (err) {
      statusBox.className = 'status-box visible error';
      statusBox.textContent = `❌ 保存失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      state.busy = false;
      updateUI();
    }
  });

  exportBtn.addEventListener('click', async () => {
    if (!state.imageFile || !state.processedVideoBytes || state.busy) return;
    state.busy = true;
    statusBox.className = 'status-box visible';
    statusBox.textContent = '正在处理图片与视频元数据并打包 ZIP...';
    updateUI();

    try {
      const jpegBytes = await fileToJpegBytes(state.imageFile);
      const result = await synthesizeLivePhotoZip(jpegBytes, state.processedVideoBytes, {
        baseName: baseNameInput.value || 'IMG_LIVE',
      });

      const zipName = `${result.baseName}_LivePhoto.zip`;
      const savedLocation = await exportZipFile(result.zipBlob, zipName);

      statusBox.className = 'status-box visible success';
      statusBox.innerHTML = `
        <div><strong>✅ 导出成功：${savedLocation}</strong>（ContentIdentifier: <code>${result.contentIdentifier}</code>）</div>
        <ul class="result-list">
          <li>📁 ${result.files.iosJpeg.path} — ${formatBytes(result.files.iosJpeg.size)}</li>
          <li>📁 ${result.files.iosMov.path} — ${formatBytes(result.files.iosMov.size)}</li>
          <li>📁 ${result.files.androidMotionPhoto.path} — ${formatBytes(result.files.androidMotionPhoto.size)}</li>
        </ul>
      `;
    } catch (err) {
      statusBox.className = 'status-box visible error';
      statusBox.textContent = `❌ 合成失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      state.busy = false;
      updateUI();
    }
  });
}

render();
