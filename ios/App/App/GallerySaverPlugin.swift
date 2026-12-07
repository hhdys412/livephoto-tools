import Foundation
import Photos
import UIKit
import Capacitor

@objc(GallerySaverPlugin)
public class GallerySaverPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "GallerySaverPlugin"
    public let jsName = "GallerySaver"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "saveIosLivePhoto", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openAppSettings", returnType: CAPPluginReturnPromise)
    ]

    @objc func openAppSettings(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if let url = URL(string: UIApplication.openSettingsURLString),
               UIApplication.shared.canOpenURL(url) {
                UIApplication.shared.open(url, options: [:]) { _ in
                    call.resolve()
                }
            } else {
                call.reject("Unable to open settings")
            }
        }
    }

    @objc func saveIosLivePhoto(_ call: CAPPluginCall) {
        guard let imageUriStr = call.getString("imageUri"),
              let videoUriStr = call.getString("videoUri"),
              let imageUrl = URL(string: imageUriStr),
              let videoUrl = URL(string: videoUriStr) else {
            call.reject("Missing or invalid imageUri / videoUri")
            return
        }

        let saveAction: () -> Void = {
            PHPhotoLibrary.shared().performChanges({
                let request = PHAssetCreationRequest.forAsset()
                let photoOptions = PHAssetResourceCreationOptions()
                photoOptions.shouldMoveFile = false
                request.addResource(with: .photo, fileURL: imageUrl, options: photoOptions)

                let videoOptions = PHAssetResourceCreationOptions()
                videoOptions.shouldMoveFile = false
                request.addResource(with: .pairedVideo, fileURL: videoUrl, options: videoOptions)
            }) { success, error in
                if success {
                    call.resolve(["saved": true])
                } else {
                    call.reject("Failed to save Live Photo: \(error?.localizedDescription ?? "Unknown error")")
                }
            }
        }

        if #available(iOS 14, *) {
            PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
                if status == .authorized || status == .limited {
                    saveAction()
                } else {
                    call.reject("Photo library permission denied", "PERMISSION_DENIED")
                }
            }
        } else {
            PHPhotoLibrary.requestAuthorization { status in
                if status == .authorized {
                    saveAction()
                } else {
                    call.reject("Photo library permission denied", "PERMISSION_DENIED")
                }
            }
        }
    }
}
