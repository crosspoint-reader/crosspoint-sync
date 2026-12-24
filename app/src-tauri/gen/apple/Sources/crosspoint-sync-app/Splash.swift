import UIKit

private var splash: UIView?

// The launch screen can only be a still picture. This lies over the app from its first frame with
// the same picture, moving, until the page has painted (launch_ready in src/lib.rs).
@_cdecl("crosspoint_show_splash")
public func showSplash(_ webview: UnsafeRawPointer) {
  let page = Unmanaged<UIView>.fromOpaque(webview).takeUnretainedValue()
  let host: UIView = page.window ?? page
  guard let view = UIStoryboard(name: "LaunchScreen", bundle: nil).instantiateInitialViewController()?.view,
    let shelf = view.viewWithTag(1), let mark = view.viewWithTag(2) else { return }
  let style = host.traitCollection.userInterfaceStyle
  // Stays as iOS showed it when set_appearance then picks the other one for the app.
  view.overrideUserInterfaceStyle = style
  view.frame = host.bounds
  view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
  host.addSubview(view)
  splash = view
  if !UIAccessibility.isReduceMotionEnabled {
    let drift = CABasicAnimation(keyPath: "transform")
    drift.toValue = CATransform3DTranslate(CATransform3DMakeScale(1.06, 1.06, 1), 0, -20, 0)
    repeating(drift, 3, on: shelf.layer)
  }
  if style == .dark { light(mark, in: view) }
  // A stuck page never hides behind it.
  DispatchQueue.main.asyncAfter(deadline: .now() + 5, execute: hideSplash)
}

@_cdecl("crosspoint_hide_splash")
public func hideSplash() {
  DispatchQueue.main.async {
    guard let view = splash else { return }
    splash = nil
    view.isUserInteractionEnabled = false
    UIView.animate(withDuration: 0.25, animations: { view.alpha = 0 }) { _ in view.removeFromSuperview() }
  }
}

private func repeating(_ animation: CABasicAnimation, _ duration: Double, on layer: CALayer) {
  animation.duration = duration
  animation.autoreverses = true
  animation.repeatCount = .infinity
  animation.isRemovedOnCompletion = false
  animation.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
  layer.add(animation, forKey: nil)
}

// The dark icon's lit windows (c-glow.svg): a glow behind each page comes up. The mark is 144 x 160.
private func light(_ mark: UIView, in view: UIView) {
  view.layoutIfNeeded()
  let behind = UIView(frame: mark.frame)
  behind.autoresizingMask = [.flexibleTopMargin, .flexibleBottomMargin, .flexibleLeftMargin, .flexibleRightMargin]
  view.insertSubview(behind, belowSubview: mark)
  for (x, y, radius) in [(54.0, 65.0, 91.0), (105.0, 99.0, 75.0)] {
    let glow = CAGradientLayer()
    glow.type = .radial
    glow.colors = [0.55, 0.3, 0.12, 0.03, 0].map { UIColor(red: 121 / 255, green: 214 / 255, blue: 161 / 255, alpha: $0).cgColor }
    glow.startPoint = CGPoint(x: 0.5, y: 0.5)
    glow.endPoint = CGPoint(x: 1, y: 1)
    glow.frame = CGRect(x: x - radius, y: y - radius, width: radius * 2, height: radius * 2)
    behind.layer.addSublayer(glow)
    let pulse = CABasicAnimation(keyPath: "opacity")
    pulse.fromValue = 0
    repeating(pulse, 1.2, on: glow)
  }
}
