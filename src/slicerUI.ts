import JSZip from 'jszip';
import { Capacitor } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { createAndroidMotionPhoto, createHuaweiLivePhoto, createIosLivePhotoJpeg } from './core/jpeg';
import { generateContentIdentifier } from './core/livephoto';
import { createIosLivePhotoMov, getVideoDuration, sliceVideoSegment } from './core/mov';
import {
  computeSlicePlan,
  GeneratedSlice,
  SliceConfig,
  synthesizeBatchLivePhotoZip,
} from './core/slicer';
import { encodeCropped3x4VideoSegment, prepareCoverImageJpeg } from './utils/videoCropper';

export interface SlicerHostCallbacks {
  detectPlatform: () => 'harmony' | 'android' | 'ios' | 'macos' | 'windows' | 'linux';
  exportZipFile: (blob: Blob, filename: string) => Promise<string>;
  blobToBase64: (blob: Blob) => Promise<string>;
  writeCacheBlob: (blob: Blob, filename: string) => Promise<string>;
  saveAndroidGallery: (uri: string, filename: string) => Promise<{ path: string }>;
  saveIosGallery: (imageUri: string, videoUri: string) => Promise<{ saved: boolean }>;
}

interface SlicerState {
  coverFile: File | null;
  videoFileName: string | null;
  videoBytes: Uint8Array | null;
  videoUrl: string | null;
  totalDuration: number;
  config: SliceConfig;
  slices: GeneratedSlice[];
  generating: boolean;
  saving: boolean;
}

export function mountSlicerUI(root: HTMLElement, host: SlicerHostCallbacks): void {
  const state: SlicerState = {
    coverFile: null,
    videoFileName: null,
    videoBytes: null,
    videoUrl: null,
    totalDuration: 0,
    config: {
      segmentDuration: 3,
      overlapEnabled: false,
      overlapInterval: 1,
      skipIntro: 0,
      skipOutro: 0,
      crop3x4: false,
    },
    slices: [],
    generating: false,
    saving: false,
  };

  // Offscreen DOM-attached video element (prevents Android WebView from throttling seeks on detached videos)
  const helperVideo = document.createElement('video');
  helperVideo.muted = true;
  helperVideo.playsInline = true;
  helperVideo.setAttribute('webkit-playsinline', 'true');
  helperVideo.preload = 'auto';
  helperVideo.style.cssText =
    'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0.001;pointer-events:none;';

  root.innerHTML = `
    <div class="slicer-wrap">
      <div class="grid" style="margin-bottom:0">
        <section class="card">
          <div class="card-title">
            <span>1. 选择统一首图（所有切片共用）</span>
          </div>
          <label class="dropzone" id="slicer-cover-dropzone">
            <input type="file" id="slicer-cover-input" accept="image/*" />
            <div class="dropzone-icon">🖼️</div>
            <div class="dropzone-text">点击或拖拽统一首图到此处</div>
            <div class="dropzone-hint">所有切出的实况照片都将使用这张封面图</div>
            <div class="file-pill" id="slicer-cover-pill" style="display:none"></div>
          </label>
        </section>

        <section class="card">
          <div class="card-title">
            <span>2. 选择要切片的视频</span>
            <button id="slicer-reselect-btn" class="btn-secondary" type="button" style="display:none">重选</button>
          </div>
          <label class="dropzone" id="slicer-dropzone">
            <input type="file" id="slicer-video-input" accept="video/*" />
            <div class="dropzone-icon">🎞️</div>
            <div class="dropzone-text">点击或拖拽长视频到此处</div>
            <div class="dropzone-hint">支持 MP4 / MOV，按下方配置批量切成多张实况照片</div>
            <div class="file-pill" id="slicer-video-pill" style="display:none"></div>
          </label>
          <label class="extract-livephoto-btn">
            <input type="file" id="slicer-raw-input" />
            <span>📁 从文件管理器选视频原文件（防相册压缩）</span>
          </label>
        </section>
      </div>

      <section class="card slicer-settings-card">
        <div class="slicer-section-label">切片设置</div>

        <div class="setting-row">
          <div class="setting-info">
            <div class="setting-title">每段时长：<strong id="val-seg-dur">3 秒</strong></div>
          </div>
          <div class="stepper">
            <button type="button" id="seg-minus">−</button>
            <button type="button" id="seg-plus">+</button>
          </div>
        </div>

        <div class="setting-row">
          <div class="setting-info">
            <div class="setting-title">重叠切片（像手机连拍实况）</div>
            <div class="setting-desc">相邻两张共用一部分画面。例：每段 3 秒、每隔 1 秒 → 0-3、1-4、2-5 秒，出图更多更密</div>
          </div>
          <label class="toggle-switch">
            <input type="checkbox" id="toggle-overlap" />
            <span class="toggle-slider"></span>
          </label>
        </div>

        <div class="setting-row" id="overlap-interval-row" style="display:none">
          <div class="setting-info">
            <div class="setting-title">切片间隔：<strong id="val-overlap-int">1 秒</strong></div>
            <div class="setting-desc">每隔多少秒切出一张新的实况照片</div>
          </div>
          <div class="stepper">
            <button type="button" id="int-minus">−</button>
            <button type="button" id="int-plus">+</button>
          </div>
        </div>

        <div class="setting-row">
          <div class="setting-info">
            <div class="setting-title">跳过片头：<strong id="val-skip-intro">0 秒</strong></div>
          </div>
          <div class="stepper">
            <button type="button" id="intro-minus">−</button>
            <button type="button" id="intro-plus">+</button>
          </div>
        </div>

        <div class="setting-row">
          <div class="setting-info">
            <div class="setting-title">跳过片尾：<strong id="val-skip-outro">0 秒</strong></div>
          </div>
          <div class="stepper">
            <button type="button" id="outro-minus">−</button>
            <button type="button" id="outro-plus">+</button>
          </div>
        </div>

        <div class="setting-row">
          <div class="setting-info">
            <div class="setting-title">裁成 3:4 竖图</div>
            <div class="setting-desc">适配小红书展示比例；横屏视频会居中裁成竖图，两侧画面会被裁掉</div>
          </div>
          <label class="toggle-switch">
            <input type="checkbox" id="toggle-crop" />
            <span class="toggle-slider"></span>
          </label>
        </div>
      </section>

      <section class="card slicer-summary-card">
        <div class="summary-row">
          <span class="summary-label">已选视频</span>
          <span class="summary-val" id="sum-video-count">0 个</span>
        </div>
        <div class="summary-row">
          <span class="summary-label">总时长</span>
          <span class="summary-val" id="sum-duration">0.0 秒</span>
        </div>
        <div class="summary-row">
          <span class="summary-label">将切出</span>
          <span class="summary-val accent" id="sum-slice-count">0 张实况</span>
        </div>
      </section>

      <div class="slicer-primary-action">
        <button id="slicer-generate-btn" class="btn-primary slicer-full-btn" type="button" disabled>
          生成预览
        </button>
      </div>

      <div id="slicer-status" class="status-box"></div>

      <section class="card" id="slicer-results-card" style="display:none">
        <div class="card-title">
          <span id="slicer-results-title">切片预览（点击任意画面播放实况）</span>
          <button id="slicer-select-all-btn" class="btn-secondary" type="button">取消全选</button>
        </div>
        <div class="slicer-grid" id="slicer-grid"></div>
        <div class="action-buttons" style="margin-top:16px">
          <button id="slicer-batch-save-btn" class="btn-save" type="button">💾 批量保存到相册</button>
          <button id="slicer-batch-zip-btn" class="btn-primary" type="button">📦 导出全部为双端 ZIP</button>
        </div>
      </section>
    </div>
  `;

  root.appendChild(helperVideo);

  const coverInput = root.querySelector('#slicer-cover-input') as HTMLInputElement;
  const coverDropzone = root.querySelector('#slicer-cover-dropzone') as HTMLLabelElement;
  const coverPill = root.querySelector('#slicer-cover-pill') as HTMLDivElement;
  const videoInput = root.querySelector('#slicer-video-input') as HTMLInputElement;
  const rawInput = root.querySelector('#slicer-raw-input') as HTMLInputElement;
  const dropzone = root.querySelector('#slicer-dropzone') as HTMLLabelElement;
  const videoPill = root.querySelector('#slicer-video-pill') as HTMLDivElement;
  const reselectBtn = root.querySelector('#slicer-reselect-btn') as HTMLButtonElement;

  const valSegDur = root.querySelector('#val-seg-dur') as HTMLElement;
  const valOverlapInt = root.querySelector('#val-overlap-int') as HTMLElement;
  const valSkipIntro = root.querySelector('#val-skip-intro') as HTMLElement;
  const valSkipOutro = root.querySelector('#val-skip-outro') as HTMLElement;
  const overlapRow = root.querySelector('#overlap-interval-row') as HTMLDivElement;

  const toggleOverlap = root.querySelector('#toggle-overlap') as HTMLInputElement;
  const toggleCrop = root.querySelector('#toggle-crop') as HTMLInputElement;

  const sumVideoCount = root.querySelector('#sum-video-count') as HTMLSpanElement;
  const sumDuration = root.querySelector('#sum-duration') as HTMLSpanElement;
  const sumSliceCount = root.querySelector('#sum-slice-count') as HTMLSpanElement;

  const generateBtn = root.querySelector('#slicer-generate-btn') as HTMLButtonElement;
  const statusBox = root.querySelector('#slicer-status') as HTMLDivElement;
  const resultsCard = root.querySelector('#slicer-results-card') as HTMLElement;
  const resultsTitle = root.querySelector('#slicer-results-title') as HTMLSpanElement;
  const selectAllBtn = root.querySelector('#slicer-select-all-btn') as HTMLButtonElement;
  const grid = root.querySelector('#slicer-grid') as HTMLDivElement;
  const batchSaveBtn = root.querySelector('#slicer-batch-save-btn') as HTMLButtonElement;
  const batchZipBtn = root.querySelector('#slicer-batch-zip-btn') as HTMLButtonElement;

  function clearGeneratedSlices(): void {
    for (const s of state.slices) {
      URL.revokeObjectURL(s.coverUrl);
      URL.revokeObjectURL(s.videoUrl);
    }
    state.slices = [];
    grid.innerHTML = '';
    resultsCard.style.display = 'none';
  }

  function refreshStats(): void {
    valSegDur.textContent = `${state.config.segmentDuration} 秒`;
    valOverlapInt.textContent = `${state.config.overlapInterval} 秒`;
    valSkipIntro.textContent = `${state.config.skipIntro} 秒`;
    valSkipOutro.textContent = `${state.config.skipOutro} 秒`;
    overlapRow.style.display = state.config.overlapEnabled ? 'flex' : 'none';

    const hasCover = Boolean(state.coverFile);
    const hasVideo = Boolean(state.videoBytes);
    sumVideoCount.textContent = hasVideo ? '1 个' : '0 个';
    sumDuration.textContent = `${state.totalDuration.toFixed(1)} 秒`;
    reselectBtn.style.display = hasVideo ? 'inline-block' : 'none';

    const plan = hasVideo ? computeSlicePlan(state.totalDuration, state.config) : [];
    sumSliceCount.textContent = `${plan.length} 张实况`;

    generateBtn.disabled = !hasCover || !hasVideo || plan.length === 0 || state.generating || state.saving;
    if (state.generating) {
      generateBtn.textContent = '正在生成切片预览...';
    } else if (!hasCover) {
      generateBtn.textContent = '请先选择统一首图';
    } else {
      generateBtn.textContent = `生成预览（${plan.length} 张实况）`;
    }
  }

  function refreshSelectionButtons(): void {
    const selected = state.slices.filter((s) => s.selected);
    const allSelected = selected.length === state.slices.length && state.slices.length > 0;
    selectAllBtn.textContent = allSelected ? '取消全选' : '全选';
    resultsTitle.textContent = `切片预览（已选 ${selected.length}/${state.slices.length} 张，点击画面播放）`;
    batchSaveBtn.disabled = selected.length === 0 || state.saving;
    batchZipBtn.disabled = selected.length === 0 || state.saving;
    batchSaveBtn.textContent = state.saving
      ? '正在批量保存...'
      : `💾 批量保存到相册（${selected.length} 张）`;
    batchZipBtn.textContent = state.saving
      ? '正在打包...'
      : `📦 导出全部为双端 ZIP（${selected.length} 张）`;
  }

  async function saveSingleSlice(slice: GeneratedSlice, btn: HTMLButtonElement): Promise<void> {
    if (state.saving) return;
    const origText = btn.textContent || '保存';
    btn.disabled = true;
    btn.textContent = '保存中...';

    const platform = host.detectPlatform();
    const base = (state.videoFileName?.replace(/\.[^.]+$/, '') || 'SLICE')
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .slice(0, 20);
    const padIdx = String(slice.index).padStart(2, '0');

    try {
      if (Capacitor.isNativePlatform() && (platform === 'android' || platform === 'harmony')) {
        const isHarmony = platform === 'harmony';
        const motionPhoto = isHarmony
          ? createHuaweiLivePhoto(slice.coverJpeg, slice.videoBytes)
          : createAndroidMotionPhoto(slice.coverJpeg, slice.videoBytes);
        const filename = isHarmony
          ? `IMG_${base}_${padIdx}.jpg`
          : `MVIMG_${base}_${padIdx}.jpg`;
        const tempUri = await host.writeCacheBlob(
          new Blob([new Uint8Array(motionPhoto)], { type: 'image/jpeg' }),
          filename
        );
        const res = await host.saveAndroidGallery(tempUri, filename);
        await Filesystem.deleteFile({ path: filename, directory: Directory.Cache }).catch(() => {});
        btn.textContent = '✓ 已存';
        statusBox.className = 'status-box visible success';
        statusBox.textContent = `✅ 第 #${slice.index} 张已保存到图库（${isHarmony ? '鸿蒙格式' : 'Android'}）：${res.path}`;
      } else if (Capacitor.isNativePlatform() && platform === 'ios') {
        const cid = generateContentIdentifier();
        const jpg = createIosLivePhotoJpeg(slice.coverJpeg, cid);
        const mov = createIosLivePhotoMov(slice.videoBytes, cid);
        const jpgName = `${base}_${padIdx}.JPG`;
        const movName = `${base}_${padIdx}.MOV`;
        const [jpgB64, movB64] = await Promise.all([
          host.blobToBase64(new Blob([new Uint8Array(jpg)], { type: 'image/jpeg' })),
          host.blobToBase64(new Blob([new Uint8Array(mov)], { type: 'video/quicktime' })),
        ]);
        const [tImg, tVid] = await Promise.all([
          Filesystem.writeFile({ path: jpgName, data: jpgB64, directory: Directory.Cache }),
          Filesystem.writeFile({ path: movName, data: movB64, directory: Directory.Cache }),
        ]);
        await host.saveIosGallery(tImg.uri, tVid.uri);
        await Promise.all([
          Filesystem.deleteFile({ path: jpgName, directory: Directory.Cache }).catch(() => {}),
          Filesystem.deleteFile({ path: movName, directory: Directory.Cache }).catch(() => {}),
        ]);
        btn.textContent = '✓ 已存';
        statusBox.className = 'status-box visible success';
        statusBox.textContent = `✅ 第 #${slice.index} 张已保存到 iOS「照片」App`;
      } else if (platform === 'ios' || platform === 'macos') {
        const cid = generateContentIdentifier();
        const jpg = createIosLivePhotoJpeg(slice.coverJpeg, cid);
        const mov = createIosLivePhotoMov(slice.videoBytes, cid);
        const zip = new JSZip();
        zip.file(`${base}_${padIdx}.JPG`, jpg);
        zip.file(`${base}_${padIdx}.MOV`, mov);
        const zipBlob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
        const zipName = `${base}_${padIdx}_iOS_LivePhoto.zip`;
        await host.exportZipFile(zipBlob, zipName);
        btn.textContent = '✓ 已下';
        statusBox.className = 'status-box visible success';
        statusBox.textContent = `✅ 已下载第 #${slice.index} 张 iOS 实况包：${zipName}`;
      } else {
        const isHarmony = platform === 'harmony';
        const motionPhoto = isHarmony
          ? createHuaweiLivePhoto(slice.coverJpeg, slice.videoBytes)
          : createAndroidMotionPhoto(slice.coverJpeg, slice.videoBytes);
        const filename = isHarmony
          ? `IMG_${base}_${padIdx}.jpg`
          : `MVIMG_${base}_${padIdx}.jpg`;
        const blob = new Blob([new Uint8Array(motionPhoto)], { type: 'image/jpeg' });
        await host.exportZipFile(blob, filename);
        btn.textContent = '✓ 已下';
        statusBox.className = 'status-box visible success';
        statusBox.textContent = `✅ 已下载第 #${slice.index} 张${isHarmony ? '鸿蒙' : ''}动态照片：${filename}`;
      }
    } catch (err) {
      btn.textContent = origText;
      statusBox.className = 'status-box visible error';
      statusBox.textContent = `❌ 第 #${slice.index} 张保存失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      btn.disabled = false;
    }
  }

  function renderSliceGrid(): void {
    grid.innerHTML = '';
    const isNative = Capacitor.isNativePlatform();
    const singleBtnLabel = isNative ? '💾 保存' : '📥 下载';

    for (const slice of state.slices) {
      const item = document.createElement('div');
      item.className = `slice-item ${state.config.crop3x4 ? 'ratio-3x4' : ''}`;
      item.innerHTML = `
        <div class="slice-media">
          <span class="live-badge"><span class="live-dot"></span> LIVE</span>
          <label class="slice-check" title="勾选导出">
            <input type="checkbox" ${slice.selected ? 'checked' : ''} />
          </label>
          <img src="${slice.coverUrl}" alt="Slice ${slice.index}" />
          <video src="${slice.videoUrl}" playsinline webkit-playsinline="true" muted loop preload="metadata"></video>
        </div>
        <div class="slice-caption">
          <span>#${slice.index} · ${slice.start.toFixed(1)}-${slice.end.toFixed(1)}s</span>
          <button type="button" class="slice-save-btn">${singleBtnLabel}</button>
        </div>
      `;

      const media = item.querySelector('.slice-media') as HTMLDivElement;
      const vid = item.querySelector('video') as HTMLVideoElement;
      const checkbox = item.querySelector('input[type="checkbox"]') as HTMLInputElement;
      const saveBtn = item.querySelector('.slice-save-btn') as HTMLButtonElement;

      checkbox.addEventListener('click', (e) => e.stopPropagation());
      checkbox.addEventListener('change', () => {
        slice.selected = checkbox.checked;
        refreshSelectionButtons();
      });

      saveBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void saveSingleSlice(slice, saveBtn);
      });

      media.addEventListener('click', () => {
        const playing = media.classList.contains('playing');
        if (playing) {
          media.classList.remove('playing');
          vid.pause();
        } else {
          media.classList.add('playing');
          vid.currentTime = 0;
          vid.play().catch(() => {});
        }
      });

      grid.appendChild(item);
    }

    resultsCard.style.display = state.slices.length > 0 ? 'block' : 'none';
    refreshSelectionButtons();
  }

  async function loadVideoFile(file: File): Promise<void> {
    clearGeneratedSlices();
    statusBox.className = 'status-box';
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (state.videoUrl) URL.revokeObjectURL(state.videoUrl);

    const url = URL.createObjectURL(new Blob([bytes], { type: 'video/mp4' }));
    state.videoBytes = bytes;
    state.videoFileName = file.name;
    state.videoUrl = url;

    // Probe duration from MP4 header first, fallback to HTMLVideoElement metadata
    let duration = 0;
    try {
      duration = getVideoDuration(bytes);
    } catch {
      duration = 0;
    }

    helperVideo.src = url;
    helperVideo.load();
    await new Promise<void>((resolve) => {
      const done = () => {
        helperVideo.removeEventListener('loadedmetadata', done);
        helperVideo.removeEventListener('error', done);
        resolve();
      };
      helperVideo.addEventListener('loadedmetadata', done, { once: true });
      helperVideo.addEventListener('error', done, { once: true });
      setTimeout(done, 2500);
    });

    if (Number.isFinite(helperVideo.duration) && helperVideo.duration > 0) {
      duration = helperVideo.duration;
    }

    state.totalDuration = duration;
    videoPill.textContent = `${file.name} (${(bytes.length / (1024 * 1024)).toFixed(2)} MB)`;
    videoPill.style.display = 'inline-block';
    refreshStats();
  }

  // Stepper bindings
  const bindStepper = (minusId: string, plusId: string, onChange: (delta: number) => void) => {
    root.querySelector(minusId)?.addEventListener('click', () => {
      onChange(-1);
      refreshStats();
    });
    root.querySelector(plusId)?.addEventListener('click', () => {
      onChange(1);
      refreshStats();
    });
  };

  bindStepper('#seg-minus', '#seg-plus', (d) => {
    state.config.segmentDuration = Math.max(1, Math.min(10, state.config.segmentDuration + d));
    if (state.config.overlapInterval > state.config.segmentDuration) {
      state.config.overlapInterval = state.config.segmentDuration;
    }
  });
  bindStepper('#int-minus', '#int-plus', (d) => {
    state.config.overlapInterval = Math.max(
      1,
      Math.min(state.config.segmentDuration, state.config.overlapInterval + d)
    );
  });
  bindStepper('#intro-minus', '#intro-plus', (d) => {
    state.config.skipIntro = Math.max(0, state.config.skipIntro + d);
  });
  bindStepper('#outro-minus', '#outro-plus', (d) => {
    state.config.skipOutro = Math.max(0, state.config.skipOutro + d);
  });

  toggleOverlap.addEventListener('change', () => {
    state.config.overlapEnabled = toggleOverlap.checked;
    refreshStats();
  });

  toggleCrop.addEventListener('change', () => {
    state.config.crop3x4 = toggleCrop.checked;
    refreshStats();
  });

  function loadCoverFile(file: File): void {
    clearGeneratedSlices();
    state.coverFile = file;
    coverPill.textContent = `${file.name} (${(file.size / 1024).toFixed(1)} KB)`;
    coverPill.style.display = 'inline-block';
    refreshStats();
  }

  coverInput.addEventListener('change', () => {
    const f = coverInput.files?.[0];
    if (f) loadCoverFile(f);
    coverInput.value = '';
  });

  coverDropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    coverDropzone.classList.add('dragover');
  });
  coverDropzone.addEventListener('dragleave', () => coverDropzone.classList.remove('dragover'));
  coverDropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    coverDropzone.classList.remove('dragover');
    const f = e.dataTransfer?.files?.[0];
    if (f) loadCoverFile(f);
  });

  videoInput.addEventListener('change', () => {
    const f = videoInput.files?.[0];
    if (f) void loadVideoFile(f);
    videoInput.value = '';
  });

  rawInput.addEventListener('change', () => {
    const f = rawInput.files?.[0];
    if (f) void loadVideoFile(f);
    rawInput.value = '';
  });

  reselectBtn.addEventListener('click', () => videoInput.click());

  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('dragover');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    const f = e.dataTransfer?.files?.[0];
    if (f) void loadVideoFile(f);
  });

  selectAllBtn.addEventListener('click', () => {
    const allSelected = state.slices.every((s) => s.selected);
    for (const s of state.slices) s.selected = !allSelected;
    grid.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach((cb) => {
      cb.checked = !allSelected;
    });
    refreshSelectionButtons();
  });

  generateBtn.addEventListener('click', async () => {
    if (!state.coverFile || !state.videoBytes || state.generating) return;
    const plan = computeSlicePlan(state.totalDuration, state.config);
    if (plan.length === 0) return;

    clearGeneratedSlices();
    state.generating = true;
    statusBox.className = 'status-box visible';
    statusBox.textContent = `正在处理统一首图并切分 0 / ${plan.length} 张实况...`;
    refreshStats();

    try {
      // Prepare the single shared cover JPEG & single preview URL once for all slices
      const sharedCoverJpeg = await prepareCoverImageJpeg(state.coverFile, state.config.crop3x4);
      const sharedCoverUrl = URL.createObjectURL(
        new Blob([new Uint8Array(sharedCoverJpeg)], { type: 'image/jpeg' })
      );
      let usedCropFallback = false;
      let cropEncoderDisabled = false;

      for (let i = 0; i < plan.length; i++) {
        const range = plan[i];
        const prefix = `正在生成第 ${i + 1} / ${plan.length} 张（${range.start.toFixed(1)}s - ${range.end.toFixed(1)}s）`;
        statusBox.textContent = `${prefix}${state.config.crop3x4 && !cropEncoderDisabled ? ' [3:4 裁切]' : ''}...`;

        // Yield to UI thread so progress updates visibly and MediaCodec releases resources cleanly
        await new Promise((r) => setTimeout(r, 20));

        // Slice video (3:4 WebCodecs re-encode if crop enabled & supported, else lossless container slice)
        let videoBytes: Uint8Array | null = null;
        if (state.config.crop3x4 && !cropEncoderDisabled) {
          try {
            videoBytes = await encodeCropped3x4VideoSegment(
              helperVideo,
              range.start,
              range.end,
              15,
              (done, total) => {
                statusBox.textContent = `${prefix} [3:4 裁切 ${done}/${total} 帧]...`;
              }
            );
          } catch {
            videoBytes = null;
          }
          if (!videoBytes) {
            usedCropFallback = true;
            cropEncoderDisabled = true;
          }
        }
        if (!videoBytes) {
          videoBytes = sliceVideoSegment(state.videoBytes, range.start, range.end);
        }

        const videoUrl = URL.createObjectURL(new Blob([new Uint8Array(videoBytes)], { type: 'video/mp4' }));

        state.slices.push({
          index: range.index,
          start: range.start,
          end: range.end,
          coverJpeg: sharedCoverJpeg,
          videoBytes,
          coverUrl: sharedCoverUrl,
          videoUrl,
          selected: true,
        });
      }

      renderSliceGrid();
      statusBox.className = 'status-box visible success';
      statusBox.textContent = usedCropFallback
        ? `✅ 已生成 ${state.slices.length} 张实况预览（封面已裁成 3:4 竖图；当前浏览器不支持视频硬编裁切，视频保留无损原画）`
        : `✅ 已成功切出 ${state.slices.length} 张实况照片！点击任意卡片可预览，确认后点击下方批量保存或导出 ZIP。`;
    } catch (err) {
      statusBox.className = 'status-box visible error';
      statusBox.textContent = `❌ 切片失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      state.generating = false;
      refreshStats();
    }
  });

  batchZipBtn.addEventListener('click', async () => {
    const selected = state.slices.filter((s) => s.selected);
    if (selected.length === 0 || state.saving) return;
    state.saving = true;
    refreshSelectionButtons();
    statusBox.className = 'status-box visible';
    statusBox.textContent = `正在打包 ${selected.length} 张双端实况照片为 ZIP...`;

    try {
      const base = (state.videoFileName?.replace(/\.[^.]+$/, '') || 'SLICE').slice(0, 24);
      const { zipBlob, count } = await synthesizeBatchLivePhotoZip(selected, base);
      const zipName = `${base}_Slices_${count}.zip`;
      const savedPath = await host.exportZipFile(zipBlob, zipName);
      statusBox.className = 'status-box visible success';
      statusBox.textContent = `✅ 已导出 ${count} 张实况照片（含 ios/ 与 android/ 文件夹）：${savedPath}`;
    } catch (err) {
      statusBox.className = 'status-box visible error';
      statusBox.textContent = `❌ 导出 ZIP 失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      state.saving = false;
      refreshSelectionButtons();
    }
  });

  batchSaveBtn.addEventListener('click', async () => {
    const selected = state.slices.filter((s) => s.selected);
    if (selected.length === 0 || state.saving) return;
    state.saving = true;
    refreshSelectionButtons();

    const platform = host.detectPlatform();
    const base = (state.videoFileName?.replace(/\.[^.]+$/, '') || 'SLICE')
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .slice(0, 20);

    try {
      if (Capacitor.isNativePlatform() && (platform === 'android' || platform === 'harmony')) {
        const isHarmony = platform === 'harmony';
        for (let i = 0; i < selected.length; i++) {
          const s = selected[i];
          statusBox.className = 'status-box visible';
          statusBox.textContent = `正在保存到系统图库（${i + 1} / ${selected.length}）...`;
          const motionPhoto = isHarmony
            ? createHuaweiLivePhoto(s.coverJpeg, s.videoBytes)
            : createAndroidMotionPhoto(s.coverJpeg, s.videoBytes);
          const filename = isHarmony
            ? `IMG_${base}_${String(s.index).padStart(2, '0')}.jpg`
            : `MVIMG_${base}_${String(s.index).padStart(2, '0')}.jpg`;
          const tempUri = await host.writeCacheBlob(
            new Blob([new Uint8Array(motionPhoto)], { type: 'image/jpeg' }),
            filename
          );
          await host.saveAndroidGallery(tempUri, filename);
          await Filesystem.deleteFile({ path: filename, directory: Directory.Cache }).catch(() => {});
        }
        statusBox.className = 'status-box visible success';
        statusBox.textContent = `✅ 已将 ${selected.length} 张${isHarmony ? '鸿蒙 / 华为' : ''}动态照片全部保存到 DCIM/Camera/，打开系统图库即可查看！`;
      } else if (Capacitor.isNativePlatform() && platform === 'ios') {
        for (let i = 0; i < selected.length; i++) {
          const s = selected[i];
          statusBox.className = 'status-box visible';
          statusBox.textContent = `正在保存到 iOS 照片（${i + 1} / ${selected.length}）...`;
          const cid = generateContentIdentifier();
          const jpg = createIosLivePhotoJpeg(s.coverJpeg, cid);
          const mov = createIosLivePhotoMov(s.videoBytes, cid);
          const jpgName = `${base}_${String(s.index).padStart(2, '0')}.JPG`;
          const movName = `${base}_${String(s.index).padStart(2, '0')}.MOV`;
          const [jpgB64, movB64] = await Promise.all([
            host.blobToBase64(new Blob([new Uint8Array(jpg)], { type: 'image/jpeg' })),
            host.blobToBase64(new Blob([new Uint8Array(mov)], { type: 'video/quicktime' })),
          ]);
          const [tImg, tVid] = await Promise.all([
            Filesystem.writeFile({ path: jpgName, data: jpgB64, directory: Directory.Cache }),
            Filesystem.writeFile({ path: movName, data: movB64, directory: Directory.Cache }),
          ]);
          await host.saveIosGallery(tImg.uri, tVid.uri);
          await Promise.all([
            Filesystem.deleteFile({ path: jpgName, directory: Directory.Cache }).catch(() => {}),
            Filesystem.deleteFile({ path: movName, directory: Directory.Cache }).catch(() => {}),
          ]);
        }
        statusBox.className = 'status-box visible success';
        statusBox.textContent = `✅ 已将 ${selected.length} 张实况照片全部保存到 iOS「照片」App！`;
      } else {
        // Web / Desktop fallback: bundle into a single ZIP so browser doesn't block multi-downloads
        statusBox.className = 'status-box visible';
        statusBox.textContent = `正在打包 ${selected.length} 张实况照片...`;
        const { zipBlob, count } = await synthesizeBatchLivePhotoZip(selected, base);
        const zipName = `${base}_LivePhoto_${count}.zip`;
        await host.exportZipFile(zipBlob, zipName);
        statusBox.className = 'status-box visible success';
        statusBox.textContent = `✅ 网页端已为您打包下载 ${count} 张实况照片：${zipName}`;
      }
    } catch (err) {
      statusBox.className = 'status-box visible error';
      statusBox.textContent = `❌ 批量保存失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      state.saving = false;
      refreshSelectionButtons();
    }
  });

  refreshStats();
}
