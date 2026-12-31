import UIKit
import WebKit

// The page's search in the system's top bar: a button that grows into a field. src/tabbar.js says when a page has one.
// What happens in it goes back to the page as `crosspoint-search` window events.

/// json: the search, or null to take it away.
@_cdecl("crosspoint_page_search")
public func pageSearch(_ webview: UnsafeRawPointer, _ json: UnsafePointer<CChar>?) {
  guard #available(iOS 26.0, *) else { return }
  let page = Unmanaged<WKWebView>.fromOpaque(webview).takeUnretainedValue()
  let search = json.flatMap { try? JSONDecoder().decode(Search.self, from: Data(String(cString: $0).utf8)) }
  MainActor.assumeIsolated {
    let bar = page.window?.rootViewController.flatMap(selectedBar)
    if let search, let current = PageSearch.current, current.id == search.id, current.bar === bar { return current.show(search) }
    PageSearch.current?.remove()
    PageSearch.current = search.flatMap { search in bar.flatMap { PageSearch(search, in: $0, on: page) } }
  }
}

private struct Search: Decodable { let id, placeholder, value: String; let open: Bool }

/// The bar belongs to the tab bar plugin, which has one for each tab.
@MainActor private func selectedBar(_ parent: UIViewController) -> UINavigationController? {
  if let tabs = parent as? UITabBarController { return tabs.selectedViewController as? UINavigationController }
  return parent.children.lazy.compactMap(selectedBar).first
}

@available(iOS 26.0, *)
@MainActor private final class PageSearch: NSObject, UISearchControllerDelegate, UISearchBarDelegate {
  static var current: PageSearch?
  let id: String
  private let controller = UISearchController(searchResultsController: nil)
  private weak var page: WKWebView?
  private(set) weak var bar: UINavigationController?
  private var item: UINavigationItem? { bar?.topViewController?.navigationItem }

  init(_ search: Search, in bar: UINavigationController, on page: WKWebView) {
    id = search.id
    self.page = page
    self.bar = bar
    super.init()
    bar.topViewController?.definesPresentationContext = true
    controller.obscuresBackgroundDuringPresentation = false
    controller.hidesNavigationBarDuringPresentation = false
    controller.searchBar.placeholder = search.placeholder
    controller.searchBar.autocapitalizationType = .none
    controller.searchBar.autocorrectionType = .no
    item?.preferredSearchBarPlacement = .integratedButton
    item?.searchController = controller
    show(search)
    controller.delegate = self
    controller.searchBar.delegate = self
  }

  /// Opened by the page (a search without matches), it doesn't bring up the keyboard.
  func show(_ search: Search) {
    // Left of the page's buttons. The plugin sets those anew when one changes, and hides a bar without any.
    if let item, !buttons.contains(item.searchBarPlacementBarButtonItem) {
      item.rightBarButtonItems = (item.rightBarButtonItems ?? []) + [item.searchBarPlacementBarButtonItem]
    }
    bar?.setNavigationBarHidden(false, animated: false)
    guard !controller.isActive else { return }
    controller.searchBar.text = search.value
    guard search.open else { return }
    controller.isActive = true
    DispatchQueue.main.async { [controller] in controller.searchBar.resignFirstResponder() }
  }

  private var buttons: [UIBarButtonItem] { (item?.leftBarButtonItems ?? []) + (item?.rightBarButtonItems ?? []) }

  func remove() {
    controller.delegate = nil
    controller.searchBar.delegate = nil
    controller.isActive = false
    item?.searchController = nil
    item?.rightBarButtonItems?.removeAll { $0 === item?.searchBarPlacementBarButtonItem }
    if buttons.isEmpty { bar?.setNavigationBarHidden(true, animated: false) }
  }

  private func send(_ event: [String: String]) {
    guard let json = try? JSONEncoder().encode(event) else { return }
    page?.evaluateJavaScript("dispatchEvent(new CustomEvent('crosspoint-search',{detail:\(String(decoding: json, as: UTF8.self))}))")
  }

  func willPresentSearchController(_ searchController: UISearchController) { send(["on": "open"]) }
  func willDismissSearchController(_ searchController: UISearchController) { send(["on": "close"]) }
  func searchBar(_ searchBar: UISearchBar, textDidChange text: String) { if controller.isActive { send(["on": "change", "value": text]) } }
  func searchBarSearchButtonClicked(_ searchBar: UISearchBar) { send(["on": "submit"]) }
}
