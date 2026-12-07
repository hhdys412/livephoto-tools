import Foundation
import Photos
import UIKit
import AVFoundation
import ImageIO
import CoreMedia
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
              let sourceImageUrl = URL(string: imageUriStr),
              let sourceVideoUrl = URL(string: videoUriStr) else {
            call.reject("Missing or invalid imageUri / videoUri")
            return
        }

        let performSave: () -> Void = {
            DispatchQueue.global(qos: .userInitiated).async {
                let assetIdentifier = UUID().uuidString
                let tempDir = FileManager.default.temporaryDirectory
                let outImageUrl = tempDir.appendingPathComponent("lp_\(assetIdentifier).jpg")
                let outVideoUrl = tempDir.appendingPathComponent("lp_\(assetIdentifier).mov")

                let cleanup = {
                    try? FileManager.default.removeItem(at: outImageUrl)
                    try? FileManager.default.removeItem(at: outVideoUrl)
                }

                // 1. Write native Apple-tagged JPEG via CGImageDestination
                guard self.writeLivePhotoImage(
                    from: sourceImageUrl,
                    to: outImageUrl,
                    assetIdentifier: assetIdentifier
                ) else {
                    cleanup()
                    call.reject("Failed to prepare Live Photo still image")
                    return
                }

                // 2. Write native Apple-compliant QuickTime MOV with content.identifier + timed still-image-time track
                self.writeLivePhotoVideo(
                    from: sourceVideoUrl,
                    to: outVideoUrl,
                    assetIdentifier: assetIdentifier
                ) { videoErr in
                    if let videoErr = videoErr {
                        cleanup()
                        call.reject("Failed to prepare Live Photo video: \(videoErr.localizedDescription)")
                        return
                    }

                    // 3. Save paired photo + video into iOS Photos as a real Live Photo
                    PHPhotoLibrary.shared().performChanges({
                        let request = PHAssetCreationRequest.forAsset()
                        let photoOptions = PHAssetResourceCreationOptions()
                        photoOptions.shouldMoveFile = false
                        request.addResource(with: .photo, fileURL: outImageUrl, options: photoOptions)

                        let videoOptions = PHAssetResourceCreationOptions()
                        videoOptions.shouldMoveFile = false
                        request.addResource(with: .pairedVideo, fileURL: outVideoUrl, options: videoOptions)
                    }) { success, error in
                        cleanup()
                        if success {
                            call.resolve(["saved": true])
                        } else {
                            call.reject("Failed to save Live Photo: \(error?.localizedDescription ?? "Unknown error")")
                        }
                    }
                }
            }
        }

        if #available(iOS 14, *) {
            PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
                if status == .authorized || status == .limited {
                    performSave()
                } else {
                    call.reject("Photo library permission denied", "PERMISSION_DENIED")
                }
            }
        } else {
            PHPhotoLibrary.requestAuthorization { status in
                if status == .authorized {
                    performSave()
                } else {
                    call.reject("Photo library permission denied", "PERMISSION_DENIED")
                }
            }
        }
    }

    private func writeLivePhotoImage(from srcUrl: URL, to dstUrl: URL, assetIdentifier: String) -> Bool {
        guard let imageSource = CGImageSourceCreateWithURL(srcUrl as CFURL, nil),
              let cgImage = CGImageSourceCreateImageAtIndex(imageSource, 0, nil) else {
            return false
        }

        var metadata = (CGImageSourceCopyPropertiesAtIndex(imageSource, 0, nil) as? [String: Any]) ?? [:]
        var makerApple = (metadata[kCGImagePropertyMakerAppleDictionary as String] as? [String: Any]) ?? [:]
        makerApple["17"] = assetIdentifier
        metadata[kCGImagePropertyMakerAppleDictionary as String] = makerApple

        guard let dest = CGImageDestinationCreateWithURL(dstUrl as CFURL, "public.jpeg" as CFString, 1, nil) else {
            return false
        }
        CGImageDestinationAddImage(dest, cgImage, metadata as CFDictionary)
        return CGImageDestinationFinalize(dest)
    }

    private func writeLivePhotoVideo(
        from srcUrl: URL,
        to dstUrl: URL,
        assetIdentifier: String,
        completion: @escaping (Error?) -> Void
    ) {
        try? FileManager.default.removeItem(at: dstUrl)

        let asset = AVURLAsset(url: srcUrl)
        guard let videoTrack = asset.tracks(withMediaType: .video).first else {
            completion(NSError(domain: "GallerySaver", code: -2, userInfo: [NSLocalizedDescriptionKey: "No video track found"]))
            return
        }

        do {
            let reader = try AVAssetReader(asset: asset)
            let writer = try AVAssetWriter(outputURL: dstUrl, fileType: .mov)

            // Top-level QuickTime content.identifier metadata
            let idItem = AVMutableMetadataItem()
            idItem.key = "com.apple.quicktime.content.identifier" as (NSCopying & NSObjectProtocol)
            idItem.keySpace = .quickTimeMetadata
            idItem.value = assetIdentifier as (NSCopying & NSObjectProtocol)
            idItem.dataType = kCMMetadataBaseDataType_UTF8 as String
            writer.metadata = [idItem]

            // Video reader & writer
            let videoReaderOutput = AVAssetReaderTrackOutput(
                track: videoTrack,
                outputSettings: [
                    kCVPixelBufferPixelFormatTypeKey as String: Int(kCVPixelFormatType_32BGRA)
                ]
            )
            videoReaderOutput.alwaysCopiesSampleData = false
            reader.add(videoReaderOutput)

            let naturalSize = videoTrack.naturalSize
            let outWidth = max(2, Int(naturalSize.width) & ~1)
            let outHeight = max(2, Int(naturalSize.height) & ~1)
            let videoWriterInput = AVAssetWriterInput(
                mediaType: .video,
                outputSettings: [
                    AVVideoCodecKey: AVVideoCodecType.h264,
                    AVVideoWidthKey: outWidth,
                    AVVideoHeightKey: outHeight
                ]
            )
            videoWriterInput.expectsMediaDataInRealTime = false
            videoWriterInput.transform = videoTrack.preferredTransform
            writer.add(videoWriterInput)

            // Optional audio reader & writer
            var audioReaderOutput: AVAssetReaderTrackOutput?
            var audioWriterInput: AVAssetWriterInput?
            if let audioTrack = asset.tracks(withMediaType: .audio).first {
                let aOut = AVAssetReaderTrackOutput(
                    track: audioTrack,
                    outputSettings: [AVFormatIDKey: kAudioFormatLinearPCM]
                )
                aOut.alwaysCopiesSampleData = false
                if reader.canAdd(aOut) {
                    reader.add(aOut)
                    let aIn = AVAssetWriterInput(
                        mediaType: .audio,
                        outputSettings: [
                            AVFormatIDKey: kAudioFormatMPEG4AAC,
                            AVNumberOfChannelsKey: 2,
                            AVSampleRateKey: 44100,
                            AVEncoderBitRateKey: 128000
                        ]
                    )
                    aIn.expectsMediaDataInRealTime = false
                    if writer.canAdd(aIn) {
                        writer.add(aIn)
                        audioReaderOutput = aOut
                        audioWriterInput = aIn
                    }
                }
            }

            // Required Apple Live Photo timed metadata track: com.apple.quicktime.still-image-time
            let spec: [String: Any] = [
                kCMMetadataFormatDescriptionMetadataSpecificationKey_Identifier as String: "mdta/com.apple.quicktime.still-image-time",
                kCMMetadataFormatDescriptionMetadataSpecificationKey_DataType as String: kCMMetadataBaseDataType_SInt8 as String
            ]
            var metaDesc: CMFormatDescription?
            CMMetadataFormatDescriptionCreateWithMetadataSpecifications(
                allocator: kCFAllocatorDefault,
                metadataType: kCMMetadataFormatType_Boxed,
                metadataSpecifications: [spec] as CFArray,
                formatDescriptionOut: &metaDesc
            )

            let metaInput = AVAssetWriterInput(
                mediaType: .metadata,
                outputSettings: nil,
                sourceFormatHint: metaDesc
            )
            metaInput.expectsMediaDataInRealTime = false
            let metaAdaptor = AVAssetWriterInputMetadataAdaptor(assetWriterInput: metaInput)
            writer.add(metaInput)

            guard reader.startReading(), writer.startWriting() else {
                completion(reader.error ?? writer.error ?? NSError(domain: "GallerySaver", code: -3, userInfo: [NSLocalizedDescriptionKey: "Failed to start reader/writer"]))
                return
            }

            writer.startSession(atSourceTime: .zero)

            // Write still-image-time = 0 sample at t = 0
            let stillTimeItem = AVMutableMetadataItem()
            stillTimeItem.key = "com.apple.quicktime.still-image-time" as (NSCopying & NSObjectProtocol)
            stillTimeItem.keySpace = .quickTimeMetadata
            stillTimeItem.value = NSNumber(value: 0)
            stillTimeItem.dataType = kCMMetadataBaseDataType_SInt8 as String
            let metaGroup = AVTimedMetadataGroup(
                items: [stillTimeItem],
                timeRange: CMTimeRange(start: .zero, duration: CMTime(value: 1, timescale: 30))
            )
            metaAdaptor.append(metaGroup)
            metaInput.markAsFinished()

            let group = DispatchGroup()

            group.enter()
            let videoQueue = DispatchQueue(label: "com.livephototools.videoQueue")
            videoWriterInput.requestMediaDataWhenReady(on: videoQueue) {
                while videoWriterInput.isReadyForMoreMediaData {
                    if let sample = videoReaderOutput.copyNextSampleBuffer() {
                        if !videoWriterInput.append(sample) {
                            break
                        }
                    } else {
                        videoWriterInput.markAsFinished()
                        group.leave()
                        break
                    }
                }
            }

            if let aOut = audioReaderOutput, let aIn = audioWriterInput {
                group.enter()
                let audioQueue = DispatchQueue(label: "com.livephototools.audioQueue")
                aIn.requestMediaDataWhenReady(on: audioQueue) {
                    while aIn.isReadyForMoreMediaData {
                        if let sample = aOut.copyNextSampleBuffer() {
                            if !aIn.append(sample) {
                                break
                            }
                        } else {
                            aIn.markAsFinished()
                            group.leave()
                            break
                        }
                    }
                }
            }

            group.notify(queue: DispatchQueue.global(qos: .userInitiated)) {
                writer.finishWriting {
                    if writer.status == .completed {
                        completion(nil)
                    } else {
                        completion(writer.error ?? NSError(domain: "GallerySaver", code: -4, userInfo: [NSLocalizedDescriptionKey: "AVAssetWriter failed"]))
                    }
                }
            }
        } catch {
            completion(error)
        }
    }
}
