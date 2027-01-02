import UIKit
import WebKit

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

  // By default the Duo's buttons are in a bar at the side, over the text when it is closed. A book has them at the top.
  guard #available(iOS 27.1, *) else { return }
  let side = #selector(getter: UIViewController.preferredVerticalBarBehavior)
  guard let sideBar = class_getInstanceMethod(cls, side) else { return }
  let sideAnswer: @convention(block) (AnyObject) -> Int = { _ in
    (readerOpen ? UIVerticalBarBehavior.disabled : .automatic).rawValue
  }
  class_replaceMethod(cls, side, imp_implementationWithBlock(sideAnswer), method_getTypeEncoding(sideBar))
}

private var selectedClipping: Int32 = 0 // 0 not clipped yet, 1 clipped, 2 clipped with a note

// The bar at selected text shows an icon or a title, never both, so one picture holds the two.
private func iconAndText(_ symbol: String, _ title: String) -> UIImage {
  let font = UIFont.preferredFont(forTextStyle: .subheadline)
  let text = NSMutableAttributedString()
  if let icon = UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(font: font)) {
    text.append(NSAttributedString(attachment: NSTextAttachment(image: icon)))
  }
  text.append(NSAttributedString(string: " " + title))
  text.addAttribute(.font, value: font, range: NSRange(location: 0, length: text.length))
  let size = text.size()
  let image = UIGraphicsImageRenderer(size: CGSize(width: ceil(size.width), height: ceil(size.height)))
    .image { _ in text.draw(at: .zero) }.withRenderingMode(.alwaysTemplate)
  image.accessibilityLabel = title
  return image
}

// iOS has no setting for the lines between the buttons of the bar, so they are hidden as it appears.
private func hideBarLines(_ tries: Int = 30) {
  func lines(_ view: UIView) -> [UIView] {
    guard let bar = view as? UICollectionView else { return view.subviews.flatMap(lines) }
    return bar.subviews.filter { $0 is UICollectionReusableView && !($0 is UICollectionViewCell) && $0.bounds.width <= 1 }.flatMap(\.subviews)
  }
  DispatchQueue.main.asyncAfter(deadline: .now() + 1 / 60) {
    let found = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows).flatMap(lines).filter { !$0.isHidden }
    found.forEach { $0.isHidden = true }
    if found.isEmpty && tries > 0 { hideBarLines(tries - 1) }
  }
}

// Adds the clipping buttons to the menu iOS shows at selected text, while a book is open.
private let addClippingMenu: Void = {
  let selector = #selector(UIResponder.buildMenu(with:))
  guard let method = class_getInstanceMethod(WKWebView.self, selector) else { return }
  typealias Build = @convention(c) (AnyObject, Selector, AnyObject) -> Void
  let original = unsafeBitCast(method_getImplementation(method), to: Build.self)
  let build: @convention(block) (AnyObject, AnyObject) -> Void = { page, builder in
    original(page, selector, builder)
    guard readerOpen, let page = page as? WKWebView, let builder = builder as? UIMenuBuilder, builder.system == .context else { return }
    // Not in a text field, such as the note before iOS 26.
    let edits = [#selector(UIResponderStandardEditActions.cut(_:)), #selector(UIResponderStandardEditActions.paste(_:))]
    guard !edits.contains(where: { page.canPerformAction($0, withSender: nil) }) else { return }
    page.evaluateJavaScript("dispatchEvent(new Event('reader-menu'))")
    // In the bar as one picture, in the list behind the arrow as a normal row.
    let note = (selectedClipping == 2 ? String(localized: "Edit note") : String(localized: "Add note"), "pencil", "note")
    let buttons = selectedClipping > 0 ? [note, (String(localized: "Remove clipping"), "minus.circle", "remove")] : [(String(localized: "Clip"), "quote.opening", "clip"), note]
    let clipping = { (inBar: Bool) in
      buttons.map { title, symbol, id in
        UIAction(title: inBar ? "" : title, image: inBar ? iconAndText(symbol, title) : UIImage(systemName: symbol), attributes: id == "remove" ? .destructive : []) { [weak page] _ in
          page?.evaluateJavaScript("dispatchEvent(new CustomEvent('reader-clip',{detail:'\(id)'}))")
        }
      }
    }
    // iOS adds its own only next to a Look Up in the bar.
    let search = UIAction(title: String(localized: "Search Web"), image: UIImage(systemName: "magnifyingglass")) { [weak page] _ in
      page?.evaluateJavaScript("getSelection().toString()") { text, _ in
        var url = URLComponents(string: "x-web-search://")
        url?.queryItems = [URLQueryItem(name: text as? String ?? "", value: nil)]
        if let url = url?.url { UIApplication.shared.open(url) }
      }
    }
    hideBarLines()
    builder.replaceChildren(ofMenu: .root) { items in
      let list = items.map { item in
        guard let menu = item as? UIMenu else { return item }
        if menu.identifier == .standardEdit { menu.preferredElementSize = .large }
        guard menu.identifier == .lookup else { return menu }
        // The Look Up icon of Apple Books.
        if let lookUp = menu.children.first as? UICommand,
           let icon = UIImage(systemName: "text.page.badge.magnifyingglass") { lookUp.image = icon }
        return menu.replacingChildren(menu.children + [search])
      }
      let arrow = UIImage(systemName: "chevron.right")
      arrow?.accessibilityLabel = String(localized: "More")
      return clipping(true) + [UIMenu(image: arrow, children: [UIMenu(options: .displayInline, children: clipping(false))] + list)]
    }
  }
  class_replaceMethod(WKWebView.self, selector, imp_implementationWithBlock(build), method_getTypeEncoding(method))
}()

@_cdecl("crosspoint_reader_selection")
public func readerSelection(_ clipping: Int32) -> Bool {
  DispatchQueue.main.async { selectedClipping = clipping }
  return UIAccessibility.isVoiceOverRunning
}

// A book's paper sets the brightness the page sees (set_appearance). The window keeps the system's, for the sheets.
// This unseen view in the window tells the page when that changes, also before iOS 17, which has no call for it.
private final class AppearanceView: UIView {
  weak var page: WKWebView?
  override func traitCollectionDidChange(_ before: UITraitCollection?) {
    super.traitCollectionDidChange(before)
    guard let before, before.userInterfaceStyle != traitCollection.userInterfaceStyle else { return }
    page?.evaluateJavaScript("dispatchEvent(new CustomEvent('crosspoint-appearance',{detail:\(traitCollection.userInterfaceStyle == .dark)}))")
  }
}

@_cdecl("crosspoint_follow_appearance")
public func followAppearance(_ webview: UnsafeRawPointer) {
  let page = Unmanaged<WKWebView>.fromOpaque(webview).takeUnretainedValue()
  guard let window = page.window, !window.subviews.contains(where: { $0 is AppearanceView }) else { return }
  let view = AppearanceView()
  view.isHidden = true
  view.page = page
  window.insertSubview(view, at: 0)
}

@_cdecl("crosspoint_reader")
public func readerDisplay(_ open: Bool, _ orientation: Int32) {
  func update() {
    // Keep the screen on while reading. iOS ignores this while the app is in the background.
    UIApplication.shared.isIdleTimerDisabled = open
    _ = addClippingMenu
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
      if #available(iOS 27.1, *) { root.setNeedsUpdateOfVerticalBarConfiguration() }
      root.setNeedsUpdateOfSupportedInterfaceOrientations()
    }
    if let mask = readerOrientations { scene.requestGeometryUpdate(.iOS(interfaceOrientations: mask)) }
  }
  if Thread.isMainThread { update() } else { DispatchQueue.main.sync { update() } }
}
