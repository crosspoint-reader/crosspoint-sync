import UIKit

@_cdecl("crosspoint_reader")
public func readerDisplay(_ open: Bool, _ awake: Bool, _ orientation: Int32, _ word: UnsafePointer<CChar>) -> Int32 {
  let term = String(cString: word)
  func update() -> Int32 {
    let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first { $0.activationState == .foregroundActive }
    if !term.isEmpty {
      guard let root = scene?.keyWindow?.rootViewController else { return -1 }
      root.present(UIReferenceLibraryViewController(term: term), animated: true)
      return 0
    }
    if orientation >= 0 {
      UIApplication.shared.isIdleTimerDisabled = open && awake
      UIDevice.current.isBatteryMonitoringEnabled = open
      let modes: [UIInterfaceOrientationMask] = [.allButUpsideDown, .portrait, .landscapeRight, .portraitUpsideDown, .landscapeLeft]
      let index = open && orientation <= 4 ? Int(orientation) : 0
      scene?.requestGeometryUpdate(.iOS(interfaceOrientations: modes[index]))
    }
    return Int32((UIDevice.current.batteryLevel * 100).rounded())
  }
  return Thread.isMainThread ? update() : DispatchQueue.main.sync { update() }
}
