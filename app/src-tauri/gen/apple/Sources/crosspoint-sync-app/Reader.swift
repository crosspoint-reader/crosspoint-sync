import UIKit
import Darwin

@_cdecl("crosspoint_reader_is_duo")
public func readerIsDuo() -> Bool {
  if let model = ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] {
    return model == "iPhone19,4"
  }
  var model = [CChar](repeating: 0, count: 128)
  var size = model.count
  let result = model.withUnsafeMutableBufferPointer { sysctlbyname("hw.machine", $0.baseAddress, &size, nil, 0) }
  return result == 0 && String(cString: model) == "iPhone19,4"
}

@_cdecl("crosspoint_reader")
public func readerDisplay(_ open: Bool, _ orientation: Int32) {
  func update() {
    let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first { $0.activationState == .foregroundActive }
    if orientation >= 0 {
      let modes: [UIInterfaceOrientationMask] = [.allButUpsideDown, .portrait, .landscapeRight, .portraitUpsideDown, .landscapeLeft]
      let index = open && orientation <= 4 ? Int(orientation) : 0
      scene?.requestGeometryUpdate(.iOS(interfaceOrientations: modes[index]))
    }
  }
  if Thread.isMainThread { update() } else { DispatchQueue.main.sync { update() } }
}
