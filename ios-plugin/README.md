# iOS 原生相册保存插件接入说明

执行 `npm install @capacitor/ios@^6.2.0 && npx cap add ios` 生成 Xcode 工程后：

1. 将本目录下的 `GallerySaverPlugin.swift` 拖入 Xcode 的 `App/App/` 目录（勾选 Copy items if needed）。
2. 在 `ios/App/App/Info.plist` 中添加相册写入权限描述：
   ```xml
   <key>NSPhotoLibraryAddUsageDescription</key>
   <string>用于将合成的实况照片保存到系统照片相册</string>
   ```
3. 在 `MainViewController`（或 `CAPBridgeViewController` 子类）的 `capacitorDidLoad()` 中注册插件：
   ```swift
   bridge?.registerPluginInstance(GallerySaverPlugin())
   ```
完成后，在 iOS 设备上点击 **「💾 保存到照片（iOS 实况照片）」** 即可直接将 `.JPG` + `.MOV` 作为完整实况照片写入系统「照片」App。
