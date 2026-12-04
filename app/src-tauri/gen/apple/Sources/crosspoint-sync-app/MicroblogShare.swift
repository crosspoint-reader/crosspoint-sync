import UIKit

@_cdecl("crosspoint_open_microblog")
public func openMicroblog(_ rawText: UnsafePointer<CChar>) {
  let text = String(cString: rawText)
  var native = URLComponents(string: "microblog://post")
  native?.queryItems = [URLQueryItem(name: "text", value: text)]
  var web = URLComponents(string: "https://micro.blog/post")
  web?.queryItems = [URLQueryItem(name: "bookmarklet", value: "true"), URLQueryItem(name: "text", value: text)]
  let nativeQuery = native?.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
  let webQuery = web?.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
  native?.percentEncodedQuery = nativeQuery
  web?.percentEncodedQuery = webQuery
  guard let appURL = native?.url, let webURL = web?.url else { return }
  UIApplication.shared.open(appURL, options: [:]) { opened in
    if !opened { UIApplication.shared.open(webURL, options: [:]) }
  }
}
