import './styles.css';
import JSZip from 'jszip';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import {
  createAndroidMotionPhoto,
  createIosLivePhotoJpeg,
  extractEmbeddedVideoFromMotionPhoto,
  isJpeg,
} from './core/jpeg';
import { generateContentIdentifier, synthesizeLivePhotoZip } from './core/livephoto';
import { createIosLivePhotoMov, trimVideoFront } from './core/mov';
import { fileToJpegBytes } from './utils/imageConverter';

interface GallerySaverPlugin {
  saveMotionPhoto(options: { uri: string; filename: string }): Promise<{ path: string }>;
  saveIosLivePhoto(options: { imageUri: string; videoUri: string }): Promise<{ saved: boolean }>;
}

const GallerySaver = registerPlugin<GallerySaverPlugin>('GallerySaver');

type DevicePlatform = 'android' | 'ios' | 'macos' | 'windows' | 'linux';

function detectDevicePlatform(): DevicePlatform {
  const capPlatform = Capacitor.getPlatform();
  if (capPlatform === 'android') return 'android';
  if (capPlatform === 'ios') return 'ios';

  const ua = navigator.userAgent.toLowerCase();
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

async function exportZipFile(blob: Blob, filename: string): Promise<string> {
  if (Capacitor.isNativePlatform()) {
    const base64 = await blobToBase64(blob);
    const saved = await Filesystem.writeFile({
      path: filename,
      data: base64,
      directory: Directory.Documents,
    });
    try {
      await Share.share({
        title: filename,
        url: saved.uri,
        dialogTitle: '导出 Live Photo ZIP',
      });
    } catch {
      // User dismissed share sheet; file is still saved in Documents
    }
    return `Documents/${filename}`;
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
          <span class="badge">iOS JPG + MOV</span>
          <span class="badge">Android MotionPhoto</span>
          <span class="badge">ZIP 分类导出</span>
        </div>
      </header>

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
  `;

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
  const currentPlatform = detectDevicePlatform();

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
    saveGalleryBtn.textContent = state.busy ? '正在保存...' : getSaveButtonLabel(currentPlatform);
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
    state.busy = true;
    statusBox.className = 'status-box visible';
    statusBox.textContent = `正在根据当前机型（${currentPlatform.toUpperCase()}）合成并保存...`;
    updateUI();

    try {
      const jpegBytes = await fileToJpegBytes(state.imageFile);
      const baseName = (baseNameInput.value.trim() || `IMG_${Date.now().toString().slice(-4)}`).replace(
        /[^a-zA-Z0-9_-]/g,
        '_'
      );

      if (currentPlatform === 'android') {
        const motionPhotoBytes = createAndroidMotionPhoto(jpegBytes, state.processedVideoBytes);
        const filename = `MV${baseName}.jpg`;
        const blob = new Blob([new Uint8Array(motionPhotoBytes)], { type: 'image/jpeg' });

        if (Capacitor.isNativePlatform()) {
          const base64 = await blobToBase64(blob);
          const tempFile = await Filesystem.writeFile({
            path: filename,
            data: base64,
            directory: Directory.Cache,
          });
          const res = await GallerySaver.saveMotionPhoto({
            uri: tempFile.uri,
            filename,
          });
          // Clean up temp cache file
          await Filesystem.deleteFile({ path: filename, directory: Directory.Cache }).catch(() => {});

          statusBox.className = 'status-box visible success';
          statusBox.innerHTML = `
            <div><strong>✅ 已直接保存到系统相册（Android 动态照片）</strong></div>
            <ul class="result-list">
              <li>🖼️ 保存位置：${res.path}（${formatBytes(motionPhotoBytes.length)}）</li>
              <li>💡 打开系统「相册」即可直接查看并播放动态照片</li>
            </ul>
          `;
        } else {
          await exportZipFile(blob, filename);
          statusBox.className = 'status-box visible success';
          statusBox.textContent = `✅ 已保存 Android 动态照片：${filename}（${formatBytes(motionPhotoBytes.length)}）`;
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
