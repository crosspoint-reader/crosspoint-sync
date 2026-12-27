import UIKit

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

// The orientations the open reader allows; nil leaves the app's own choice.
private var readerOrientations: UIInterfaceOrientationMask?
private var readerOpen = false
private var hookedControllers = Set<ObjectIdentifier>()

// UIKit asks the root view controller on every rotation. Its class comes from the app runtime,
// so its answers are replaced once to follow the open reader, falling back to the original.
private func followReader(_ controller: UIViewController) {
  let cls: AnyClass = type(of: controller)
  guard hookedControllers.insert(ObjectIdentifier(cls)).inserted else { return }
  let selector = #selector(getter: UIViewController.supportedInterfaceOrientations)
  guard let method = class_getInstanceMethod(cls, selector) else { return }
  typealias Getter = @convention(c) (AnyObject, Selector) -> UInt
  let original = unsafeBitCast(method_getImplementation(method), to: Getter.self)
  let answer: @convention(block) (AnyObject) -> UInt = { controller in
    readerOrientations?.rawValue ?? original(controller, selector)
  }
  class_replaceMethod(cls, selector, imp_implementationWithBlock(answer), method_getTypeEncoding(method))

  // A closed iPhone Duo has its clock beside the page. A book uses that space (see reader.css).
  let hidden = #selector(getter: UIViewController.prefersStatusBarHidden)
  guard readerIsDuo(), let bar = class_getInstanceMethod(cls, hidden) else { return }
  typealias BarGetter = @convention(c) (AnyObject, Selector) -> Bool
  let originalBar = unsafeBitCast(method_getImplementation(bar), to: BarGetter.self)
  let barAnswer: @convention(block) (AnyObject) -> Bool = { controller in
    let size = (controller as? UIViewController)?.view.bounds.size ?? .zero
    return readerOpen && max(size.width, size.height) <= 700 || originalBar(controller, hidden)
  }
  class_replaceMethod(cls, hidden, imp_implementationWithBlock(barAnswer), method_getTypeEncoding(bar))
}

@_cdecl("crosspoint_reader")
public func readerDisplay(_ open: Bool, _ orientation: Int32) {
  func update() {
    // Keep the screen on while reading. iOS ignores this while the app is in the background.
    UIApplication.shared.isIdleTimerDisabled = open
    readerOpen = open
    guard orientation >= 0 else { return }
    // Index 0 is Device: no lock.
    let modes: [UIInterfaceOrientationMask] = [[], .portrait, .landscapeRight, .portraitUpsideDown, .landscapeLeft]
    // Set even without an active scene, so a reader closed in the background unlocks the app.
    readerOrientations = open && (1...4).contains(orientation) ? modes[Int(orientation)] : nil
    guard let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first(where: { $0.activationState == .foregroundActive })
    else { return }
    if let root = scene.keyWindow?.rootViewController {
      followReader(root)
      root.setNeedsStatusBarAppearanceUpdate()
      root.setNeedsUpdateOfSupportedInterfaceOrientations()
    }
    if let mask = readerOrientations { scene.requestGeometryUpdate(.iOS(interfaceOrientations: mask)) }
  }
  if Thread.isMainThread { update() } else { DispatchQueue.main.sync { update() } }
}
