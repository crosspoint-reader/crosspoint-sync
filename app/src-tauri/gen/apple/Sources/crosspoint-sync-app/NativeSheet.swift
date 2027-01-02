import SwiftUI
import UIKit
import WebKit

// Bottom sheets on iPhone, centred ones on iPad. src/nativeSheet.js sends each sheet as JSON and keeps its state;
// taps and typing go back to the page as `crosspoint-sheet` window events.

@_cdecl("crosspoint_present_sheet")
public func presentSheet(_ webview: UnsafeRawPointer, _ json: UnsafePointer<CChar>) {
  guard #available(iOS 26.0, *) else { return }
  let page = Unmanaged<WKWebView>.fromOpaque(webview).takeUnretainedValue()
  do {
    let sheet = try JSONDecoder().decode(Sheet.self, from: Data(String(cString: json).utf8))
    MainActor.assumeIsolated { sheet.anchor == nil ? SheetHost.show(sheet, over: page) : AnchoredMenu.show(sheet, over: page) }
  } catch { NSLog("Sheet: %@", "\(error)") }
}

@_cdecl("crosspoint_dismiss_sheet")
public func dismissSheet(_ id: UnsafePointer<CChar>) {
  guard #available(iOS 26.0, *) else { return }
  let id = String(cString: id)
  MainActor.assumeIsolated { SheetHost.open.removeValue(forKey: id)?.dismiss(animated: true) }
}

// MARK: What the page sends

private struct Sheet: Decodable {
  let id: String
  let title: String?
  var rows: [Row]
  let back: Bool?
  let dismissible: Bool?
  /// Opens at full height instead of as tall as its rows.
  let full: Bool?
  /// The button on the page where the rows open as a system menu instead of a sheet.
  let anchor: Anchor?
  let look: Look
  let fonts: [String]?

  var canClose: Bool { dismissible != false }
  /// The `submit` row shown as a check button in the header.
  var check: Row? { rows.first { $0.check == true } }
  var hasBar: Bool { back == true || canClose || check != nil }
  var folds: Bool { rows.contains { $0.fold == true } }
}

private struct Anchor: Decodable { let x, y, width, height: CGFloat }

private struct Look: Decodable {
  let dark: Bool
  let tint, found, background, box, border, text, secondary, destructive, rating: Hex
  /// Behind the font size buttons.
  var gray: AnyShapeStyle { AnyShapeStyle(border.opacity(0.7)) }
}

/// A colour as #rrggbb.
private struct Hex: Decodable, Hashable, ShapeStyle {
  let color: Color
  init(from decoder: Decoder) throws {
    let n = Int(try decoder.singleValueContainer().decode(String.self).dropFirst(), radix: 16) ?? 0
    color = Color(red: Double(n >> 16 & 255) / 255, green: Double(n >> 8 & 255) / 255, blue: Double(n & 255) / 255)
  }
  func resolve(in environment: EnvironmentValues) -> Color { color }
}

private struct Row: Decodable, Identifiable {
  enum Kind: String, Decodable {
    case text, textfield, textarea, search, toggle, datetime, select, segmented, stepper, rating
    /// info: a heading with its `detail` below, in a card.
    case chips, image, grid, buttons, submit, section, info
  }
  struct Option: Decodable, Hashable {
    let value, label: String
    var sfSymbol, image: String?
    /// A sample of a book page: "Aa" in these colors.
    var page, ink: Hex?
    /// Not a choice: a tap sends `onRow` with its value.
    var action, disabled: Bool?
  }
  struct Item: Decodable, Identifiable { let id, image: String; let label: String? }

  let id: String
  /// None: a row to tap.
  let kind: Kind?
  /// The label in three parts, with the middle one bold: words that were searched for.
  let parts: [String]?
  /// Scrolled to when the sheet opens.
  let show: Bool?
  let label: String?
  let detail, value, placeholder, image, sfSymbol, badge, copyValue, keyboard: String?
  /// A field: title of a button after it.
  let actionLabel: String?
  let options: [Option]?
  let items: [Item]?
  let min, max, step: Double?
  /// How far a row to tap is moved in, under the one it belongs to.
  let indent: CGFloat?
  /// `button`: drawn on the sheet itself, not as a list row. `link`: centred plain text.
  /// `on`: a toggle's state, or whether a row to tap is the chosen one.
  let on, disabled, destructive, button, link, check: Bool?
  /// The sheet opens this tall; pulling it up hides this row and shows the rest.
  let fold: Bool?
  /// A field that has the keyboard from the start; Return submits the sheet.
  let focus: Bool?

  var name: String { label ?? "" }
  var isCard: Bool {
    switch kind {
    case nil: button != true && link != true
    case .toggle, .datetime, .select, .info: true
    case .segmented: button != true && !name.isEmpty
    default: false
    }
  }
  var isField: Bool { [.textfield, .textarea, .chips].contains(kind) }
  var isButton: Bool { kind == .submit || button == true && kind == nil }

  /// Text as the field may hold it.
  func clean(_ text: String) -> String {
    guard kind == .textfield || kind == .textarea else { return text }
    let kept = switch keyboard {
    case "number": text.filter { "0123456789".contains($0) }
    case "decimal": text.filter { "0123456789.,".contains($0) }
    default: text
    }
    return max.map { String(kept.prefix(Int($0))) } ?? kept
  }
}

/// Rows drawn together: a card of list rows, or one row on the sheet itself.
private struct Block: Identifiable {
  var rows: [Row]
  let top, bottom: CGFloat
  var id: String { rows[0].id }

  static func list(_ rows: [Row]) -> [Block] {
    var blocks: [Block] = []
    var gap: CGFloat = rows.first?.kind == .text || rows.first?.kind == .rating ? 10 : 12
    for (i, row) in rows.enumerated() {
      if row.kind == .section { gap = 20; continue }
      if row.isCard, gap == 0, let last = blocks.last?.rows.last, last.isCard, last.fold != true {
        blocks[blocks.count - 1].rows.append(row)
        continue
      }
      let next = i + 1 < rows.count ? rows[i + 1] : nil
      let card = next?.isCard == true
      let (top, bottom): (CGFloat, CGFloat) = switch row.kind {
      case _ where row.isCard: (0, 0)
      case .text: (row.copyValue != nil ? 8 : i > 0 && rows[i - 1].isCard ? 12 : 4, card || next?.isField == true ? 12 : 4)
      case .textfield, .textarea, .chips: (i > 0 && row.name != row.placeholder ? 14 : 6, card ? 12 : 6)
      case .search: (i > 0 ? 12 : 0, 12)
      case .image: (8, card ? 16 : 8)
      case .grid: (11, 11)
      case .segmented, .stepper: (6, card ? 12 : 6)
      case _ where row.isButton: (i > 0 && rows[i - 1].isButton ? 4 : 16, 4)
      default: (4, 4)
      }
      blocks.append(Block(rows: [row], top: gap + top, bottom: bottom))
      gap = 0
    }
    return blocks
  }
}

// MARK: The sheet

@available(iOS 26.0, *) @MainActor @Observable
private final class SheetModel {
  var sheet: Sheet
  /// Height that shows every row, or every row up to the fold.
  var fit: CGFloat = 0
  /// A long sheet has its title above the rows, a short one beside the close button.
  var largeTitle = false
  var screen = CGSize.zero
  /// Text typed into a list but not added yet; saving adds it.
  @ObservationIgnored var unsaved: [String: () -> Void] = [:]
  @ObservationIgnored var send: (_ handler: String, _ row: String?, _ value: String?) -> Void = { _, _, _ in }
  @ObservationIgnored var close: () -> Void = {}
  @ObservationIgnored var expand: () -> Void = {}
  @ObservationIgnored var resize: () -> Void = {}

  init(_ sheet: Sheet) { self.sheet = sheet }

  var bar: CGFloat { sheet.hasBar ? 68 : 20 }

  func measured(_ rows: CGFloat, screen: CGSize) {
    if self.screen != screen { self.screen = screen }
    let title = (sheet.title ?? "") as NSString
    let font = UIFont.preferredFont(forTextStyle: .title3)
    let wide = title.size(withAttributes: [.font: font]).width > min(screen.width, SheetHost.padWidth) - 152
    // A picture or a fold needs the height more. 100: the status bar and the home indicator.
    let long = !sheet.folds && !sheet.rows.contains { $0.kind == .image } && rows + bar > screen.height - 100
    // Stays large while a search shortens the rows.
    if !largeTitle, long || wide || !sheet.hasBar { largeTitle = true }
    // An iPad sheet has no home indicator below its rows.
    let height = rows + bar + (SheetHost.isPad ? 20 : 8)
    guard abs(height - fit) > 1 else { return }
    fit = height
    resize()
  }

  func submit(_ id: String) {
    // Ending the edit takes over a pending autocorrection.
    UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    DispatchQueue.main.async { [self] in
      unsaved.values.forEach { $0() }
      send("onSubmit", id, nil)
    }
  }
}

private extension WKWebView {
  func sheetEvents(_ id: String) -> (_ handler: String, _ row: String?, _ value: String?) -> Void {
    { [weak self] handler, row, value in
      let detail = ["id": id, "on": handler, "row": row, "value": value].compactMapValues { $0 }
      guard let json = try? JSONEncoder().encode(detail) else { return }
      self?.evaluateJavaScript("dispatchEvent(new CustomEvent('crosspoint-sheet',{detail:\(String(decoding: json, as: UTF8.self))}))")
    }
  }
}

/// An unseen button over the page's own one: iOS opens a menu only from a button. It goes when the menu closes.
@available(iOS 26.0, *)
private final class AnchoredMenu: UIButton {
  private static var current: AnchoredMenu?
  /// The menu tapped while this one closes; iOS shows one at a time.
  private var waiting: Sheet?
  private var closing = false
  private var id = ""
  private var closed: () -> Void = {}

  static func show(_ sheet: Sheet, over page: WKWebView) {
    sheet.fonts.map(SheetFont.load)
    guard current?.id != sheet.id, let at = sheet.anchor else { return }
    if let current, current.closing {
      if let old = current.waiting, old.id != sheet.id { page.sheetEvents(old.id)("onDismiss", nil, nil) }
      current.waiting = sheet
      return
    }
    current?.end()
    let send = page.sheetEvents(sheet.id)
    let button = AnchoredMenu(frame: CGRect(x: at.x, y: at.y, width: at.width, height: at.height))
    button.id = sheet.id
    button.overrideUserInterfaceStyle = sheet.look.dark ? .dark : .light
    let actions = { (destructive: Bool) in
      sheet.rows.filter { ($0.destructive == true) == destructive }.map { row in
        UIAction(title: row.name, image: row.sfSymbol.flatMap { UIImage(systemName: $0) }, attributes: destructive ? .destructive : []) { _ in send("onRow", row.id, nil) }
      }
    }
    // Remove is last, after a line, also in a menu that opens upward.
    button.menu = UIMenu(children: actions(false) + [UIMenu(options: .displayInline, children: actions(true))])
    button.preferredMenuElementOrder = .fixed
    button.showsMenuAsPrimaryAction = true
    button.closed = { send("onDismiss", nil, nil) }
    current = button
    page.addSubview(button)
    button.performPrimaryAction()
  }

  override func contextMenuInteraction(_ interaction: UIContextMenuInteraction, willEndFor configuration: UIContextMenuConfiguration, animator: (any UIContextMenuInteractionAnimating)?) {
    super.contextMenuInteraction(interaction, willEndFor: configuration, animator: animator)
    closing = true
    animator.map { $0.addCompletion(end) } ?? end()
  }

  private func end() {
    guard Self.current === self else { return }
    let page = superview as? WKWebView
    removeFromSuperview()
    Self.current = nil
    closed()
    if let waiting, let page { Self.show(waiting, over: page) }
  }
}

@available(iOS 26.0, *)
private final class SheetHost: UIHostingController<SheetView>, UIAdaptivePresentationControllerDelegate {
  static var open: [String: SheetHost] = [:]
  /// An iPad sheet is this wide and as tall as its rows, and cannot be pulled up.
  static let padWidth: CGFloat = 580
  static let isPad = UIDevice.current.userInterfaceIdiom == .pad
  private let model: SheetModel
  private let page: WKWebView

  static func show(_ sheet: Sheet, over page: WKWebView) {
    sheet.fonts.map(SheetFont.load)
    if let host = open[sheet.id] { return host.update(sheet) }
    let host = SheetHost(sheet, over: page)
    open[sheet.id] = host
    host.appear()
  }

  private init(_ sheet: Sheet, over page: WKWebView) {
    model = SheetModel(sheet)
    self.page = page
    super.init(rootView: SheetView(model: model))
    model.send = page.sheetEvents(sheet.id)
    model.close = { [weak self] in
      self?.view.endEditing(true)
      self?.dismiss(animated: true) { self?.closed() }
    }
    model.expand = { [weak self] in
      guard let sheet = self?.sheetPresentationController else { return }
      sheet.animateChanges { sheet.selectedDetentIdentifier = .large }
    }
    update(sheet)
    if sheet.full == true {
      model.largeTitle = true // not once the rows get long, which would move a field while it is typed in
      sheetPresentationController?.detents = [.large()]
      return
    }
    // iOS draws a very low sheet narrower than the others.
    sheetPresentationController?.detents = [.custom { [weak model] in min(max(model?.fit ?? 0, 130), $0.maximumDetentValue) }]
    // Twice: the first may choose the large title.
    for _ in 1...2 {
      let rows = UIHostingController(rootView: SheetRows(model: model, onlyFit: true).environment(model))
      model.measured(rows.sizeThatFits(in: CGSize(width: Self.isPad ? min(screen.width, Self.padWidth) : screen.width, height: .greatestFiniteMagnitude)).height, screen: screen)
    }
    resize()
    model.resize = { [weak self] in self?.resize() }
  }

  required init?(coder: NSCoder) { nil }

  private var screen: CGSize { page.window?.bounds.size ?? UIScreen.main.bounds.size }

  private func update(_ sheet: Sheet) {
    var sheet = sheet
    if Self.isPad { sheet.rows.removeAll { $0.fold == true } }
    let old = model.sheet
    if old.title != sheet.title { model.largeTitle = sheet.full == true }
    model.sheet = sheet
    overrideUserInterfaceStyle = sheet.look.dark ? .dark : .light
    view.backgroundColor = UIColor(sheet.look.background.color)
    isModalInPresentation = !sheet.canClose
    for row in sheet.rows where row.kind == .text && (row.destructive == true || row.id == "status") {
      if old.rows.first(where: { $0.id == row.id })?.label != row.label { AccessibilityNotification.Announcement(row.name).post() }
    }
  }

  private func resize() {
    if Self.isPad, model.sheet.full != true { preferredContentSize = CGSize(width: Self.padWidth, height: model.fit) }
    guard let sheet = sheetPresentationController else { return }
    // Full height is only offered when it shows more, and then stays.
    if sheet.detents.count == 1, model.sheet.full != true, model.sheet.folds || model.fit > screen.height - 140 {
      sheet.detents.append(.large())
      sheet.prefersGrabberVisible = model.sheet.canClose
    }
    sheet.animateChanges { sheet.invalidateDetents() }
  }

  /// iOS drops a sheet that opens while another one still moves, so this waits its turn.
  private func appear(_ tries: Int = 10) {
    guard Self.open[model.sheet.id] === self, var top = page.window?.rootViewController else { return }
    if tries > 0, let moving = top.transitionCoordinator {
      moving.animate(alongsideTransition: nil) { _ in self.appear(tries - 1) }
      return
    }
    while let next = top.presentedViewController { top = next }
    if tries > 0, top is SheetHost {
      top.dismiss(animated: true) { self.appear(tries - 1) }
    } else {
      top.present(self, animated: true)
      presentationController?.delegate = self
    }
  }

  /// VoiceOver goes to a button on the screen soon. If the page marked a text with data-focus, it belongs there,
  /// but iOS ignores some tries to move it.
  override func viewDidDisappear(_ animated: Bool) {
    super.viewDidDisappear(animated)
    let page = page
    Task { @MainActor in
      var tried = false
      for _ in 1...10 where UIAccessibility.isVoiceOverRunning {
        if (UIAccessibility.focusedElement(using: .notificationVoiceOver) as? UIView)?.window != nil {
          tried = (try? await page.evaluateJavaScript("(e => !!e && (e.blur(), setTimeout(() => e.focus({ preventScroll: true }), 100), true))(document.querySelector('[data-focus]'))")) as? Bool == true
        } else if tried { break }
        try? await Task.sleep(for: .milliseconds(500))
      }
      _ = try? await page.evaluateJavaScript("document.querySelector('[data-focus]')?.removeAttribute('data-focus'); dispatchEvent(new Event('crosspoint-sheet-closed'))")
    }
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) { closed() }

  // A book on an iPhone Duo hides the clock and the bar at the side (Reader.swift), also while a sheet is over it.
  override var prefersStatusBarHidden: Bool { presentingViewController?.prefersStatusBarHidden ?? super.prefersStatusBarHidden }
  @available(iOS 27.1, *)
  override var preferredVerticalBarBehavior: UIVerticalBarBehavior { presentingViewController?.preferredVerticalBarBehavior ?? super.preferredVerticalBarBehavior }

  private func closed() {
    let id = model.sheet.id
    if Self.open[id] === self { Self.open[id] = nil }
    model.send("onDismiss", nil, nil)
  }
}

@available(iOS 26.0, *)
private struct SheetView: View {
  let model: SheetModel
  @State private var height: CGFloat = 0
  @State private var scrolled: CGFloat = 0
  // A closed iPhone Duo keeps the side with its camera and clock free. A sheet that starts below them needs no such space,
  // until the keyboard moves it up.
  @State private var below = true

  var body: some View {
    let sheet = model.sheet, screen = model.screen
    ScrollViewReader { reader in
      ScrollView {
        // Where the sheet cannot be as tall as `fit`, such as in landscape, everything scrolls.
        let extra = height - model.fit
        SheetRows(model: model, pull: extra < -8 || scrolled > 1 ? 80 : extra).padding(.bottom, 8)
      }
      .safeAreaBar(edge: .top, spacing: 0) { header(sheet) }
      .scrollEdgeEffectStyle(.hard, for: .top).scrollEdgeEffectHidden(scrolled <= 1, for: .top)
      .scrollBounceBehavior(.basedOnSize)
      .scrollDismissesKeyboard(.interactively)
      .onScrollGeometryChange(for: CGFloat.self) { $0.contentOffset.y + $0.contentInsets.top } action: { scrolled = $1 }
      .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
      .onGeometryChange(for: Bool.self) { screen.height > screen.width && $0.frame(in: .global).minY > screen.height * 0.3 } action: { below = $0 }
      // A new error can be below the visible rows, away from a check button in the header.
      .onChange(of: sheet.rows.first { $0.destructive == true && $0.kind == .text }?.id) { _, error in
        if let error { withAnimation { reader.scrollTo(error) } }
      }
      .onAppear { if let row = sheet.rows.first(where: { $0.show == true }) { reader.scrollTo(row.id, anchor: .center) } }
    }
    .ignoresSafeArea(.container, edges: below ? .horizontal : [])
    .environment(model)
    .tint(sheet.look.tint.color)
    .foregroundStyle(sheet.look.text)
  }

  private func header(_ sheet: Sheet) -> some View {
    HStack(spacing: 12) {
      if sheet.back == true {
        circle("chevron.backward", String(localized: "Back"), .glass) { model.send("onBack", nil, nil) }
      } else if sheet.canClose {
        circle("xmark", String(localized: "Close"), .glass, model.close)
      }
      Text(sheet.title ?? "").font(.system(.title3, design: .serif)).lineLimit(1)
        .opacity(!model.largeTitle ? 1 : sheet.hasBar && scrolled > 44 ? 1 : 0)
        .animation(.easeOut(duration: 0.15), value: scrolled > 44)
        .accessibilityAddTraits(.isHeader)
        .accessibilityHidden(model.largeTitle)
      Spacer(minLength: 0)
      if let check = sheet.check {
        circle("checkmark", check.name, .glassProminent) { model.submit(check.id) }
          .foregroundStyle(.white).disabled(check.disabled == true)
      } else if sheet.back == true && sheet.canClose {
        circle("xmark", String(localized: "Close"), .glass, model.close)
      }
    }
    .padding(.horizontal, 20)
    .frame(height: 44)
    .padding(.top, 20).padding(.bottom, 4)
    .frame(height: model.bar, alignment: .top)
    .clipped(antialiased: false)
  }

  private func circle(_ symbol: String, _ name: String, _ style: some PrimitiveButtonStyle, _ action: @escaping () -> Void) -> some View {
    Button(action: action) { Image(systemName: symbol).font(.system(size: 17, weight: .medium)).frame(width: 30, height: 30) }
      .buttonBorderShape(.circle).buttonStyle(style).accessibilityLabel(name)
  }
}

@available(iOS 26.0, *)
private struct SheetRows: View {
  let model: SheetModel
  /// How far the sheet is pulled up past the fold.
  var pull: CGFloat = 0
  /// Leaves out the rows after the fold, to measure the rest.
  var onlyFit = false
  @State private var above: CGFloat = 0
  @State private var foldRow: CGFloat = 0
  @State private var closed = false

  var body: some View {
    let blocks = Block.list(model.sheet.rows.filter { $0.check != true })
    let fold = blocks.firstIndex { $0.rows[0].fold == true }
    VStack(alignment: .leading, spacing: 0) {
      VStack(alignment: .leading, spacing: 0) {
        if model.largeTitle {
          Text(model.sheet.title ?? "").font(.system(.title, design: .serif))
            .padding(.top, 12).padding(.bottom, 8).accessibilityAddTraits(.isHeader)
        }
        ForEach(blocks[..<(fold ?? blocks.count)]) { BlockView(block: $0) }
      }
      .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { above = $0; measured() }
      if let fold {
        BlockView(block: blocks[fold])
          .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { foldRow = $0; measured() }
          .frame(height: closed ? 0 : nil, alignment: .top).clipped()
          .opacity(closed ? 0 : 1).accessibilityHidden(closed)
        if !onlyFit {
          VStack(alignment: .leading, spacing: 0) { ForEach(blocks[(fold + 1)...]) { BlockView(block: $0) } }
            .padding(.top, closed ? -12 : 0)
            .opacity(min(max(pull / 80, 0), 1))
        }
      }
    }
    .padding(.horizontal, 20)
    .frame(maxWidth: .infinity, alignment: .leading)
    .onChange(of: pull) {
      let close = closed ? pull > 20 : pull > 60
      if close != closed { withAnimation { closed = close } }
    }
  }

  private func measured() {
    guard !onlyFit, above > 0 else { return }
    let screen = UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.screen.bounds.size }.first
    model.measured(above + foldRow, screen: screen ?? .zero)
  }
}

@available(iOS 26.0, *)
private struct BlockView: View {
  let block: Block
  @Environment(SheetModel.self) private var model

  var body: some View {
    Group {
      if !block.rows[0].isCard {
        RowView(row: block.rows[0])
      } else if block.rows.count > 40 {
        LazyVStack(spacing: 0) { list }.boxed(model.sheet.look, border: false)
      } else {
        VStack(spacing: 0) { list }.boxed(model.sheet.look, border: false)
      }
    }
    .id(block.id)
    .padding(.top, block.top).padding(.bottom, block.bottom)
  }

  private var list: some View {
    ForEach(block.rows) { row in
      if row.id != block.id { model.sheet.look.border.color.frame(height: 0.5).padding(.leading, 16) }
      RowView(row: row)
    }
  }
}

// MARK: Rows

@available(iOS 26.0, *)
private struct RowView: View {
  let row: Row
  @Environment(\.dynamicTypeSize) private var textSize
  @Environment(SheetModel.self) private var model
  private var look: Look { model.sheet.look }
  private var ink: AnyShapeStyle { row.destructive == true ? AnyShapeStyle(look.destructive) : AnyShapeStyle(look.text) }

  var body: some View {
    content.disabled(row.disabled == true)
  }

  @ViewBuilder private var content: some View {
    switch row.kind {
    case nil: action
    case .text: text
    case .info:
      VStack(alignment: .leading, spacing: 4) {
        Text(row.name).font(SheetFont.of(16, .semibold)).accessibilityAddTraits(.isHeader)
        Text(row.detail ?? "").font(SheetFont.of(15)).foregroundStyle(look.secondary)
      }
      .fixedSize(horizontal: false, vertical: true).cardRow(padding: 14)
    case .submit:
      Button { model.submit(row.id) } label: {
        HStack(spacing: 8) {
          if let symbol = row.sfSymbol { Image(systemName: symbol).font(.system(size: 15, weight: .semibold)) }
          Text(row.name).font(SheetFont.of(16, .semibold))
        }
      }
      .buttonStyle(BoxButton(look: look, fill: row.destructive == true ? look.destructive : look.tint))
    case .buttons:
      let columns = min(Int(row.max ?? 2), row.options?.count ?? 1)
      LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 8), count: max(columns, 1)), spacing: 8) {
        ForEach(row.options ?? [], id: \.self) { option in
          Button { model.send("onRow", option.value, nil) } label: {
            HStack(spacing: 8) {
              if let symbol = option.sfSymbol { Image(systemName: symbol).font(.system(size: 13, weight: .semibold)) }
              Text(option.label).font(SheetFont.of(14, .semibold)).lineLimit(1)
            }
          }
          .buttonStyle(BoxButton(look: look, height: 46))
        }
      }
    case .image: picture
    case .grid:
      LazyVGrid(columns: [GridItem(.adaptive(minimum: 100), spacing: 12, alignment: .top)], spacing: 12) {
        ForEach(row.items ?? []) { item in
          Button { model.send("onRow", item.id, nil) } label: {
            VStack(spacing: 4) {
              look.border.color.aspectRatio(2 / 3, contentMode: .fit)
                .overlay { Pictures.image(item.image).map { Image(uiImage: $0).resizable().scaledToFill() } }
                .clipShape(.rect(cornerRadius: 6))
              if let label = item.label { Text(label).font(SheetFont.of(11)).foregroundStyle(look.secondary).lineLimit(1) }
            }
          }
          .buttonStyle(.plain).accessibilityLabel(item.label ?? row.name)
        }
      }
    case .section: EmptyView()
    default: Live(row: row) { LiveRow(row: row, look: look, value: $0) }.id(row.id)
    }
  }

  @ViewBuilder private var action: some View {
    let tap = { row.fold == true ? model.expand() : model.send("onRow", row.id, nil) }
    if row.button == true {
      Button(action: tap) { Text(row.name).font(SheetFont.of(16, .semibold)).foregroundStyle(ink) }
        .buttonStyle(BoxButton(look: look))
    } else if row.link == true {
      Button(action: tap) { Text(row.name).font(SheetFont.of(16, .medium)).frame(maxWidth: .infinity, minHeight: 44) }
        .foregroundStyle(look.secondary)
    } else {
      Button(action: tap) {
        HStack(spacing: 12) {
          if let cover = Pictures.image(row.image) {
            Image(uiImage: cover).resizable().scaledToFill().frame(width: 36, height: 54).clipShape(.rect(cornerRadius: 4))
          }
          VStack(alignment: .leading, spacing: 2) {
            if let parts = row.parts, parts.count == 3 {
              Text("\(Text(parts[0]))\(Text(parts[1]).font(SheetFont.of(16, .bold)).foregroundStyle(look.found))\(Text(parts[2]))")
                .font(SheetFont.of(16)).foregroundStyle(ink).lineLimit(textSize.isAccessibilitySize ? nil : 3)
            } else {
              Text(row.name).font(SheetFont.of(16, row.image == nil ? .regular : .semibold)).foregroundStyle(ink)
            }
            if let detail = row.detail { Text(detail).font(SheetFont.of(14)).foregroundStyle(look.secondary) }
          }
          .multilineTextAlignment(.leading)
          Spacer(minLength: 0)
          if let badge = row.badge {
            Text(badge).font(.system(size: 12, weight: .semibold)).foregroundStyle(.white)
              .padding(.horizontal, 7).padding(.vertical, 3).background(look.tint, in: .capsule)
          } else if row.sfSymbol == "checkmark" || row.on == true {
            Image(systemName: "checkmark").fontWeight(.semibold).foregroundStyle(look.tint).accessibilityLabel(row.on == true ? "Selected" : "Current")
          } else if row.on == nil {
            Image(systemName: row.fold == true ? "chevron.down" : "chevron.forward")
              .font(.system(size: 14, weight: .semibold)).foregroundStyle(.tertiary).accessibilityHidden(true)
          }
        }
        .padding(.leading, row.indent ?? 0)
        .cardRow()
        .opacity(row.disabled == true ? 0.5 : 1)
      }
      .buttonStyle(CardButton())
    }
  }

  @ViewBuilder private var text: some View {
    if let code = row.copyValue {
      HStack(spacing: 8) {
        Text(row.name).font(.system(size: 14, design: .monospaced)).frame(maxWidth: .infinity, alignment: .leading)
        CopyButton(text: code)
      }
      .padding(.leading, 16).padding(.trailing, 4).padding(.vertical, 8)
      .boxed(look)
    } else {
      VStack(alignment: .leading, spacing: 2) {
        Text(row.name).font(SheetFont.of(15))
        if let detail = row.detail { Text(detail).font(SheetFont.of(14)) }
      }
      .foregroundStyle(row.destructive == true ? look.destructive : look.secondary)
      .fixedSize(horizontal: false, vertical: true)
    }
  }

  /// Up to 288 pt wide; a 4:5 box with a spinner until there is a picture.
  private var picture: some View {
    let image = Pictures.image(row.image)
    return Color(.tertiarySystemFill)
      .aspectRatio(image.map { $0.size.width / $0.size.height } ?? 0.8, contentMode: .fit)
      .overlay {
        if let image { Image(uiImage: image).resizable() } else if row.disabled != true { ProgressView() }
      }
      .clipShape(.rect(cornerRadius: 12))
      .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(.black.opacity(0.1)) }
      .frame(maxWidth: 288).frame(maxWidth: .infinity)
      .accessibilityElement().accessibilityLabel(row.name).accessibilityAddTraits(.isImage)
  }
}

/// Holds what a control shows. The page answers a change with the row's new value. An answer to an
/// earlier change is skipped, so fast typing is not undone; any other value replaces what is shown.
@available(iOS 26.0, *)
private struct Live<Content: View>: View {
  let row: Row
  let content: (Binding<String>) -> Content
  @Environment(SheetModel.self) private var model
  @State private var value: String
  @State private var sent: [String] = []

  init(row: Row, @ViewBuilder content: @escaping (Binding<String>) -> Content) {
    self.row = row
    self.content = content
    _value = State(initialValue: Self.value(of: row))
  }

  private static func value(of row: Row) -> String { row.value ?? (row.kind == .toggle ? "\(row.on == true)" : "") }

  var body: some View {
    content(Binding(get: { value }, set: change))
      // After the field has drawn the text, or it would keep showing what was dropped.
      .onChange(of: value) { value = row.clean(value) }
      .onChange(of: Self.value(of: row)) { _, new in
        if let i = sent.firstIndex(of: new) {
          sent.removeSubrange(...i)
        } else {
          sent = []
          value = new
        }
      }
  }

  private func change(_ new: String) {
    guard new != value else { return }
    let kept = row.clean(new), before = value
    value = new
    guard kept != before else { return }
    sent.append(kept)
    model.send("onField", row.id, kept)
  }
}

@available(iOS 26.0, *)
private struct LiveRow: View {
  let row: Row
  let look: Look
  @Binding var value: String
  @Environment(SheetModel.self) private var model
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @FocusState private var writing: Bool
  /// A row of tiles was scrolled or tapped, so it stays where it is.
  @State private var moved = false

  var body: some View {
    switch row.kind {
    case .textfield, .search, .textarea, .chips:
      VStack(alignment: .leading, spacing: 8) {
        if row.kind != .search, !row.name.isEmpty, row.name != row.placeholder {
          Text(row.name).font(SheetFont.of(14, .medium)).accessibilityHidden(true)
        }
        if row.kind == .textarea {
          TextEditor(text: $value).font(SheetFont.of(16)).scrollContentBackground(.hidden).scrollDisabled(true)
            .padding(.horizontal, 11).padding(.vertical, 4).frame(minHeight: 140).fixedSize(horizontal: false, vertical: true)
            .boxed(look).accessibilityLabel(row.name)
            .focused($writing).onAppear { if row.focus == true { writing = true } }
        } else if row.kind == .chips {
          Chips(row: row, look: look, value: $value)
        } else {
          HStack(spacing: 12) {
            BoxField(row: row, look: look, text: $value) {
              if row.actionLabel != nil { model.send("onRow", row.id, nil) }
              if row.focus == true, let submit = model.sheet.rows.first(where: { $0.kind == .submit }), submit.disabled != true {
                model.submit(submit.id)
              }
            }
            if let title = row.actionLabel {
              Button { model.send("onRow", row.id, nil) } label: { Text(title).font(SheetFont.of(16, .semibold)).padding(.horizontal, 20) }
                .buttonStyle(BoxButton(look: look, fill: look.tint, wide: false))
            }
          }
        }
      }
    case .toggle:
      Toggle(isOn: Binding(get: { value == "true" }, set: { value = "\($0)" })) { label }.cardRow()
    case .datetime: day
    case .select:
      HStack {
        label
        Spacer(minLength: 12)
        Menu { choices(row.options ?? []) } label: {
          HStack(spacing: 4) {
            Text(row.options?.first { $0.value == value }?.label ?? "").font(SheetFont.of(17))
            Image(systemName: "chevron.up.chevron.down").font(.system(size: 11, weight: .semibold))
          }
          .foregroundStyle(look.secondary).frame(minHeight: 44)
        }
        .accessibilityLabel(row.name).accessibilityValue(row.options?.first { $0.value == value }?.label ?? "")
      }
      .cardRow(padding: 0)
    case .segmented where row.name.isEmpty:
      Picker("", selection: $value) { ForEach(row.options ?? [], id: \.self) { Text($0.label).tag($0.value) } }
        .pickerStyle(.segmented).labelsHidden().controlSize(.large)
    case .segmented where row.button != true:
      HStack(spacing: 4) {
        label
        Spacer(minLength: 0)
        ForEach(row.options ?? [], id: \.self) { tile($0, small: true) }
      }
      .cardRow(padding: 2)
    case .segmented:
      if row.options?.allSatisfy({ $0.sfSymbol != nil || $0.page != nil }) == true {
        HStack(spacing: 8) { ForEach(row.options ?? [], id: \.self) { tile($0) } }
      } else {
        ScrollViewReader { reader in
          ScrollView(.horizontal) { HStack(spacing: 8) { ForEach(row.options ?? [], id: \.value) { tile($0) } }.padding(.vertical, 2) }
            .scrollIndicators(.hidden).scrollClipDisabled()
            .onScrollPhaseChange { _, phase in if phase == .interacting { moved = true } }
            // The chosen one can be past the end, also when the page chooses another.
            .onChange(of: row.options?.map(\.value), initial: true) { reader.scrollTo(row.value ?? value, anchor: .center) }
            // The drawn names come later, a few at a time, and are wider or narrower.
            .onChange(of: row.options?.map(\.image)) { if !moved { reader.scrollTo(value, anchor: .center) } }
            .onChange(of: value) {
              moved = true
              withAnimation(reduceMotion ? nil : .default) { reader.scrollTo(value) }
            }
        }
      }
    case .stepper: stepper
    case .rating: rating
    default: EmptyView()
    }
  }

  private var label: some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(row.name).font(SheetFont.of(17))
      if let detail = row.detail { Text(detail).font(SheetFont.of(14)).foregroundStyle(look.secondary) }
    }
  }

  private func choices(_ options: [Row.Option]) -> some View {
    Picker(row.name, selection: $value) { ForEach(options, id: \.self) { Text($0.label).tag($0.value) } }.pickerStyle(.inline).labelsHidden()
  }

  private var day: some View {
    HStack(spacing: 8) {
      label
      Spacer(minLength: 0)
      if value.isEmpty {
        Button("Add") { value = Self.format.string(from: .now) }.foregroundStyle(look.tint).frame(minHeight: 44)
          .accessibilityLabel("Add \(row.name)")
      } else {
        DatePicker(row.name, selection: Binding(
          get: { Self.format.date(from: value) ?? .now }, set: { value = Self.format.string(from: $0) }
        ), in: ...Date.now, displayedComponents: .date).labelsHidden()
        Button { value = "" } label: { Image(systemName: "xmark.circle.fill").frame(width: 32, height: 44) }
          .foregroundStyle(look.secondary.opacity(0.6)).accessibilityLabel("Clear \(row.name)")
      }
    }
    .cardRow(padding: 2)
  }

  private static let format: DateFormatter = {
    let format = DateFormatter()
    format.calendar = Calendar(identifier: .gregorian)
    format.locale = Locale(identifier: "en_US_POSIX")
    format.dateFormat = "yyyy-MM-dd"
    return format
  }()

  /// `small`: inside a list row, tinted when chosen.
  private func tile(_ option: Row.Option, small: Bool = false) -> some View {
    let chosen = value == option.value
    let icon = option.sfSymbol != nil || option.page != nil || small
    let shape = RoundedRectangle(cornerRadius: small ? 20 : 24)
    return Button { if option.action == true { model.send("onRow", option.value, nil) } else { value = option.value } } label: {
      Group {
        if let image = Pictures.image(option.image, scale: 3) {
          Image(uiImage: image).renderingMode(.template)
        } else if let symbol = option.sfSymbol {
          Image(systemName: symbol)
        } else {
          Text(option.page == nil ? option.label : "Aa").font(SheetFont.of(16)).lineLimit(1).minimumScaleFactor(0.4)
        }
      }
      .foregroundStyle(option.ink != nil ? AnyShapeStyle(option.ink!) : chosen && small ? AnyShapeStyle(look.tint) : chosen || !icon || option.action == true ? AnyShapeStyle(look.text) : AnyShapeStyle(look.secondary.opacity(0.6)))
      .padding(.horizontal, small ? 0 : icon && option.action != true ? 4 : 16)
      .frame(minWidth: 40, maxWidth: icon && !small ? .infinity : nil, minHeight: small ? 40 : 44)
      .background(small ? AnyShapeStyle(look.tint.opacity(chosen ? 0.08 : 0)) : AnyShapeStyle(option.page ?? look.box), in: shape)
      .overlay {
        // Around a sample, where its colors cannot hide it.
        if chosen { shape.strokeBorder(look.tint, lineWidth: small ? 1 : 2).padding(option.page == nil ? 0 : -3) }
        else if option.page != nil { shape.strokeBorder(look.border) }
      }
      .contentShape(shape)
    }
    .buttonStyle(.plain).disabled(option.disabled == true)
    .accessibilityLabel(option.label).accessibilityAddTraits(chosen ? .isSelected : [])
  }

  /// Less, the value, more. The value's own text gets the room; a number opens a menu of all sizes.
  private var stepper: some View {
    let low = row.min ?? 0, high = row.max ?? 100, step = row.step ?? 1, now = Double(value) ?? low
    let less = row.options?.first, more = row.options?.last
    // Read back by the page, so never in the region's own digits or decimal comma.
    let number = { (n: Double) in String(format: "%g", n) }
    let side = { (option: Row.Option?, name: String, size: CGFloat, next: Double, on: Bool) in
      Button { value = number(min(high, max(low, next))) } label: {
        if let symbol = option?.sfSymbol {
          Image(systemName: symbol).font(.system(size: 15, weight: .semibold))
        } else {
          Text(option?.label ?? "").font(SheetFont.of(size, .semibold))
        }
      }
      .buttonStyle(BoxButton(look: look, gray: row.detail == nil, border: false))
      .frame(maxWidth: row.detail == nil ? .infinity : 64)
      .disabled(!on)
      .accessibilityLabel(option?.sfSymbol == nil ? "\(name) \(row.name)" : option?.label ?? "")
    }
    return HStack(spacing: 8) {
      side(less, String(localized: "Decrease"), 14, now - step, now > low)
      if let detail = row.detail {
        Text(detail).font(SheetFont.of(16, .semibold)).frame(maxWidth: .infinity, minHeight: 48).background(look.box, in: .rect(cornerRadius: 24))
          .accessibilityLabel(row.name).accessibilityValue(detail)
      } else {
        Menu {
          choices(stride(from: low, through: high, by: step).map { Row.Option(value: number($0), label: number($0), sfSymbol: nil, image: nil) })
        } label: {
          Text(number(now)).font(SheetFont.of(16, .semibold)).foregroundStyle(look.text)
            .frame(width: 80).frame(minHeight: 48).background(look.gray, in: .rect(cornerRadius: 24))
        }
        .accessibilityLabel(row.name).accessibilityValue(number(now))
      }
      side(more, String(localized: "Increase"), 24, now + step, now < high)
    }
  }

  private var rating: some View {
    let whole = Int(value) ?? 0
    return VStack(alignment: .leading, spacing: 8) {
      Text(row.name).font(SheetFont.of(14)).foregroundStyle(look.secondary)
      HStack(spacing: 0) {
        ForEach(1...5, id: \.self) { n in
          // The chosen star clears.
          Button { value = n == whole ? "0" : "\(n)" } label: {
            Star().stroke(style: StrokeStyle(lineWidth: 1.9, lineJoin: .round)).background { if n <= whole { Star() } }
              .foregroundStyle(n <= whole ? AnyShapeStyle(look.rating) : AnyShapeStyle(look.secondary.opacity(0.3)))
              .frame(width: 30, height: 30).frame(width: 44, height: 44).contentShape(.rect)
          }
          .buttonStyle(.plain)
          .accessibilityLabel("\(n) of 5").accessibilityAddTraits(n == whole ? .isSelected : [])
        }
        Text(row.detail ?? "").font(SheetFont.of(13, .medium)).padding(.leading, 9)
      }
      .padding(.leading, -7)
    }
  }
}

/// The app's star icon, drawn in a 24-unit box.
private struct Star: Shape {
  func path(in rect: CGRect) -> Path {
    let points: [(CGFloat, CGFloat)] = [
      (12, 2), (15.09, 8.26), (22, 9.27), (17, 14.14), (18.18, 21.02), (12, 17.77), (5.82, 21.02), (7, 14.14), (2, 9.27), (8.91, 8.26),
    ]
    var path = Path()
    path.addLines(points.map { CGPoint(x: $0.0 * rect.width / 24, y: $0.1 * rect.height / 24) })
    path.closeSubpath()
    return path
  }
}

@available(iOS 26.0, *)
private struct BoxField: View {
  let row: Row
  let look: Look
  @Binding var text: String
  let done: () -> Void
  @FocusState private var focused: Bool
  @State private var selects = false

  var body: some View {
    HStack(spacing: 8) {
      TextField(row.name, text: $text, prompt: Text(row.placeholder ?? "").foregroundStyle(look.secondary.color))
        .font(SheetFont.of(17))
        .keyboardType(row.keyboard == "number" ? .numberPad : row.keyboard == "decimal" ? .decimalPad : row.keyboard == "url" ? .URL : .default)
        .textInputAutocapitalization(row.keyboard == nil ? .sentences : .never)
        .autocorrectionDisabled(row.keyboard != nil)
        .submitLabel(row.kind == .search ? .search : .done)
        .accessibilityLabel(row.name)
        .focused($focused)
        .onSubmit(done)
      if focused, !text.isEmpty {
        Button { text = "" } label: { Image(systemName: "xmark.circle.fill").frame(width: 24, height: 44) }
          .foregroundStyle(look.secondary.opacity(0.6)).accessibilityLabel("Clear text")
      }
    }
    .padding(.leading, 16).padding(.trailing, 12)
    .frame(minHeight: 48)
    .boxed(look)
    .contentShape(.rect).onTapGesture { focused = true }
    .onAppear {
      guard row.focus == true else { return }
      selects = row.kind == .search && !text.isEmpty
      focused = true
    }
    .onChange(of: focused) {
      // Search opened with Command-F: typing replaces the words of last time.
      guard selects else { return }
      selects = false
      DispatchQueue.main.async { UIApplication.shared.sendAction(#selector(UIResponder.selectAll(_:)), to: nil, from: nil, for: nil) }
    }
  }
}

/// Short texts as pills that wrap, with a field to add more. The value is a JSON array.
@available(iOS 26.0, *)
private struct Chips: View {
  let row: Row
  let look: Look
  @Binding var value: String
  @State private var text = ""
  @Environment(SheetModel.self) private var model

  private var items: [String] { (try? JSONDecoder().decode([String].self, from: Data(value.utf8))) ?? [] }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      if !items.isEmpty {
        Flow {
          ForEach(items, id: \.self) { item in
            Button { set(items.filter { $0 != item }) } label: {
              HStack(spacing: 11) {
                Text(item).font(SheetFont.of(14)).multilineTextAlignment(.leading)
                Image(systemName: "xmark").font(.system(size: 10, weight: .medium)).foregroundStyle(look.secondary)
              }
              .padding(.leading, 12).padding(.trailing, 11).padding(.vertical, 9).frame(minHeight: 36)
              .background(look.border.opacity(0.6), in: .rect(cornerRadius: 18))
            }
            .buttonStyle(.plain).accessibilityLabel("Remove \(item)")
          }
        }
      }
      if items.count < Int(row.max ?? .infinity) {
        HStack(spacing: 8) {
          BoxField(row: row, look: look, text: $text, done: add)
          Button(action: add) { Text("Add").font(SheetFont.of(14, .semibold)).padding(.horizontal, 16) }
            .buttonStyle(BoxButton(look: look, wide: false)).disabled(text.isEmpty)
        }
        .onChange(of: text) { model.unsaved[row.id] = text.isEmpty ? nil : add }
      }
    }
  }

  private func add() {
    let new = text.trimmingCharacters(in: .whitespacesAndNewlines)
    text = ""
    model.unsaved[row.id] = nil
    if !new.isEmpty, !items.contains(where: { $0.lowercased() == new.lowercased() }) { set(items + [new]) }
  }

  private func set(_ items: [String]) {
    value = (try? JSONEncoder().encode(items)).map { String(decoding: $0, as: UTF8.self) } ?? "[]"
  }
}

@available(iOS 26.0, *)
private struct CopyButton: View {
  let text: String
  @State private var copied = false
  var body: some View {
    Button { UIPasteboard.general.string = text; copied = true } label: {
      Image(systemName: copied ? "checkmark" : "doc.on.doc").frame(width: 44, height: 44)
    }
    .foregroundStyle(.tint).accessibilityLabel(copied ? "Copied" : "Copy")
  }
}

// MARK: Look

/// A box as wide as the sheet: filled, or white with a thin border.
@available(iOS 26.0, *)
private struct BoxButton: ButtonStyle {
  let look: Look
  var fill: Hex?
  var gray = false
  var height: CGFloat = 48
  var wide = true
  var border = true
  @Environment(\.isEnabled) private var enabled

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .foregroundStyle(fill == nil ? look.text.color : .white)
      .padding(.horizontal, 6)
      .frame(maxWidth: wide ? .infinity : nil, minHeight: height)
      .boxed(look, fill: gray ? look.gray : fill.map { AnyShapeStyle($0) }, border: border && fill == nil)
      .contentShape(.rect(cornerRadius: 24))
      .opacity(!enabled ? 0.6 : configuration.isPressed ? 0.7 : 1)
  }
}

@available(iOS 26.0, *)
private struct CardButton: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View {
    configuration.label.contentShape(.rect).background(.primary.opacity(configuration.isPressed ? 0.08 : 0))
  }
}

@available(iOS 26.0, *)
private extension View {
  func boxed(_ look: Look, fill: AnyShapeStyle? = nil, border: Bool = true) -> some View {
    background(fill ?? AnyShapeStyle(look.box)).clipShape(.rect(cornerRadius: 24))
      .overlay { if border { RoundedRectangle(cornerRadius: 24).strokeBorder(look.border) } }
  }
  /// As tall as a row in iOS Settings.
  func cardRow(padding vertical: CGFloat = 11) -> some View {
    padding(.horizontal, 16).padding(.vertical, vertical).frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
  }
}

/// Pills left to right, wrapping to new lines.
private struct Flow: Layout {
  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    place(subviews, width: proposal.width ?? .infinity) { _, _, _ in }
  }
  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    _ = place(subviews, width: bounds.width) { view, at, size in
      view.place(at: CGPoint(x: bounds.minX + at.x, y: bounds.minY + at.y), proposal: ProposedViewSize(size))
    }
  }
  private func place(_ views: Subviews, width: CGFloat, _ put: (LayoutSubview, CGPoint, CGSize) -> Void) -> CGSize {
    var x: CGFloat = 0, y: CGFloat = 0, line: CGFloat = 0
    for view in views {
      let size = view.sizeThatFits(ProposedViewSize(width: width, height: nil))
      if x > 0, x + size.width > width { (x, y, line) = (0, y + line + 8, 0) }
      put(view, CGPoint(x: x, y: y), size)
      x += size.width + 8
      line = max(line, size.height)
    }
    return CGSize(width: width.isFinite ? width : x, height: y + line)
  }
}

/// Pictures sent as data: URLs.
private enum Pictures {
  private static let cache = NSCache<NSString, UIImage>()
  static func image(_ url: String?, scale: CGFloat = 1) -> UIImage? {
    guard let url, let comma = url.firstIndex(of: ",") else { return nil }
    if let known = cache.object(forKey: url as NSString) { return known }
    guard let data = Data(base64Encoded: String(url[url.index(after: comma)...])), let image = UIImage(data: data, scale: scale) else { return nil }
    cache.setObject(image, forKey: url as NSString)
    return image
  }
}

/// The app's text font, sent once by the page; the system font until then.
private enum SheetFont {
  private static var faces: [UIFontDescriptor] = []

  /// Font files as data: URLs. The later ones fill in characters missing from the first.
  static func load(_ files: [String]) {
    faces = files.compactMap { file in
      Data(base64Encoded: String(file.drop { $0 != "," }.dropFirst())).flatMap { CTFontManagerCreateFontDescriptorFromData($0 as CFData) as UIFontDescriptor? }
    }
  }

  static func of(_ size: CGFloat, _ weight: UIFont.Weight = .regular) -> Font {
    let axis = UIFontDescriptor.AttributeName(rawValue: kCTFontVariationAttribute as String)
    let wght = 0x7767_6874, value = weight == .bold ? 700 : weight == .semibold ? 600 : weight == .medium ? 500 : 400
    let weighted = faces.map { $0.addingAttributes([axis: [wght: value]]) }
    let font = weighted.first.map { UIFont(descriptor: $0.addingAttributes([.cascadeList: Array(weighted.dropFirst())]), size: size) } ?? .systemFont(ofSize: size, weight: weight)
    return Font(UIFontMetrics.default.scaledFont(for: font))
  }
}
