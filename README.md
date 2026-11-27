# LivePhoto Studio

跨平台实况照片（Live Photo / Motion Photo）本地合成工具，同时生成 **iOS Live Photo** 与 **Android Motion Photo**，并导出为分类整理好的 ZIP 压缩包。

## 核心特性

- **纯本地二进制合成**：无需上传服务器、无需 FFmpeg，秒级导出。
- **双平台同步导出**：
  - `ios/`：`IMG_LIVE.JPG`（注入 Apple MakerNote `ContentIdentifier`）+ `IMG_LIVE.MOV`（注入 QuickTime `com.apple.quicktime.content.identifier` 与 `com.apple.quicktime.still-image-time`，自动修正 `stco`/`co64` 偏移）。
  - `android/`：`MVIMG_LIVE.jpg`（注入 XMP `GCamera:MotionPhoto` + `Container:Directory` 及兼容 `MicroVideo` 标签，并将 MP4 字节追加至 JPEG 尾部）。
- **交互式预览**：桌面端悬停、移动端长按即可预览实况效果。
- **全平台支持**：Web / PWA、Windows / macOS / Linux（Electron）、iOS / Android（Capacitor）。

## 快速开始

```bash
npm install
npm run dev
```

## 运行测试与构建

```bash
npm test
npm run build
```

## 跨平台打包

### 桌面端（Windows / macOS / Linux — Electron）

```bash
npm run electron:build:mac    # macOS (.dmg / .zip)
npm run electron:build:win    # Windows (.exe / portable)
npm run electron:build:linux  # Linux (AppImage / .deb)
```

### 移动端（iOS / Android — Capacitor）

```bash
npx cap add ios
npx cap add android
npm run cap:ios      # 构建并打开 Xcode
npm run cap:android  # 构建并打开 Android Studio
```

### 网页版 Docker 部署

```bash
# 方式 1：使用 Docker Compose 一键构建并启动（默认端口 8080）
docker compose up -d --build

# 如需指定端口（例如 3000）
PORT=3000 docker compose up -d --build

# 方式 2：直接用预构建产物（dist/ 或 release/LivePhotoStudio-web-dist.tar.gz）挂载 Nginx 秒启动
docker run -d --name livephoto-studio-web --restart unless-stopped \
  -p 8080:80 \
  -v "$(pwd)/dist:/usr/share/nginx/html:ro" \
  -v "$(pwd)/nginx.conf:/etc/nginx/conf.d/default.conf:ro" \
  nginx:1.27-alpine
```
