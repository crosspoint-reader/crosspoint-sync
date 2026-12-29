import Photos
import UIKit

private final class SaveResult: @unchecked Sendable {
  var status = PHAuthorizationStatus.notDetermined
  var failure: String?
}

/// Adds an image to the user's photo library and waits for Photos to finish.
/// Returns nil once the photo is saved, or a message (malloc'd, freed by the
/// caller) saying why it wasn't. Blocks, so never call it on the main thread.
@_cdecl("crosspoint_save_image_to_photos")
public func saveImageToPhotos(_ bytes: UnsafePointer<UInt8>, _ length: Int) -> UnsafeMutablePointer<CChar>? {
  guard let image = UIImage(data: Data(bytes: bytes, count: length)) else {
    return strdup(String(localized: "That image couldn't be read."))
  }
  // Photos won't take indexed-colour images, so redraw every image as plain
  // RGB and save it as a PNG.
  let format = UIGraphicsImageRendererFormat()
  format.scale = 1
  format.preferredRange = .standard
  let png = UIGraphicsImageRenderer(size: image.size, format: format).pngData { _ in
    image.draw(at: .zero)
  }

  let result = SaveResult()
  let done = DispatchSemaphore(value: 0)
  result.status = PHPhotoLibrary.authorizationStatus(for: .addOnly)
  if result.status == .notDetermined {
    PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
      result.status = status
      done.signal()
    }
    done.wait()
  }
  guard result.status == .authorized || result.status == .limited else {
    return strdup(String(localized: "CrossPoint Sync can't add to your photos. Turn on Photos access for CrossPoint Sync in Settings."))
  }

  PHPhotoLibrary.shared().performChanges({
    PHAssetCreationRequest.forAsset().addResource(with: .photo, data: png, options: nil)
  }) { saved, error in
    if !saved { result.failure = error?.localizedDescription ?? String(localized: "Photos didn't save the image.") }
    done.signal()
  }
  done.wait()
  return result.failure.map { strdup($0) }
}
