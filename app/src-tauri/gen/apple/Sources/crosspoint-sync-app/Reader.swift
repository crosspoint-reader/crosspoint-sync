import UIKit

@_cdecl("crosspoint_reader")
public func readerDisplay(_ open: Bool, _ awake: Bool, _ orientation: Int32) {
  func update() {
    let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first { $0.activationState == .foregroundActive }
    if orientation >= 0 {
      UIApplication.shared.isIdleTimerDisabled = open && awake
      let modes: [UIInterfaceOrientationMask] = [.allButUpsideDown, .portrait, .landscapeRight, .portraitUpsideDown, .landscapeLeft]
      let index = open && orientation <= 4 ? Int(orientation) : 0
      scene?.requestGeometryUpdate(.iOS(interfaceOrientations: modes[index]))
    }
  }
  if Thread.isMainThread { update() } else { DispatchQueue.main.sync { update() } }
}
