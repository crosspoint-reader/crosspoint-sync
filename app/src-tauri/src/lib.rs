mod books;
mod import_store;
mod imports;
#[cfg(any(target_os = "ios", all(test, target_os = "macos")))]
mod coordinated_import;
mod epub_name;
mod mdns;
mod opds;
mod refresh;
#[cfg(any(target_os = "ios", test))]
mod shortcuts_cache;
mod widget;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  tauri::Builder::default()
    // Requests go through Rust so self-hosted servers work over plain http and
    // regardless of the server's CORS_ORIGINS (the webview would block both).
    .plugin(tauri_plugin_http::init())
    // Opens share-intent links (X, Bluesky...) in the user's browser.
    .plugin(tauri_plugin_opener::init())
    // https app links back from browser sign-in (OAuth callbacks).
    .plugin(tauri_plugin_deep_link::init())
    // Taps and bumps for drag-to-reorder (iOS and Android; no-op elsewhere).
    .plugin(tauri_plugin_haptics::init())
    // Native UITabBar over the webview on iPhone (Liquid Glass on iOS 26).
    .plugin(tauri_plugin_system_components::init())
    .setup(|_app| {
      #[cfg(target_os = "ios")]
      native_scroll(_app)?;
      #[cfg(target_os = "ios")]
      hold_launch_screen(_app)?;
      #[cfg(target_os = "ios")]
      refresh::install(_app)?;
      Ok(())
    })
    .invoke_handler(tauri::generate_handler![
      imports::list_imports,
      imports::add_import,
      imports::read_import,
      imports::remove_import,
      mdns::resolve_local,
      books::opds_feed,
      books::opds_search,
      books::opds_image,
      books::download_book,
      books::list_downloads,
      books::delete_download,
      books::read_download,
      books::epub_cover,
      books::planned_download_name,
      books::send_download,
      books::send_bytes,
      books::keep_book,
      books::save_file,
      books::open_microblog,
      books::list_saved_fonts,
      books::save_font_file,
      books::read_font_file,
      books::delete_saved_font,
      widget::update_widget,
      widget::update_shortcuts,
      set_appearance,
      launch_ready,
      supports_native_chrome,
      reader_display,
      reader_is_duo,
      set_page_scroll,
      refresh::end_refresh,
    ])
    .build(tauri::generate_context!())
    .expect("error while building tauri application")
    .run(|_app, _event| {
      #[cfg(target_os = "ios")]
      if let tauri::RunEvent::Opened { urls } = _event {
        for url in urls { imports::open(_app, &url); }
      }
    });
}

// Read the real OS version; WebKit's user agent can report a compatibility version.
#[tauri::command]
fn supports_native_chrome() -> bool {
  #[cfg(target_os = "ios")]
  {
    use objc2_foundation::{NSOperatingSystemVersion, NSProcessInfo};
    NSProcessInfo::processInfo().isOperatingSystemAtLeastVersion(NSOperatingSystemVersion {
      majorVersion: 26,
      minorVersion: 0,
      patchVersion: 0,
    })
  }
  #[cfg(not(target_os = "ios"))]
  false
}

// iOS scroll view: wry turns off bounce, but native apps rubber-band (even on pages too
// short to scroll). Also the edge swipe back (and forward) through the app's history.
#[cfg(target_os = "ios")]
fn native_scroll(app: &tauri::App) -> tauri::Result<()> {
  use tauri::Manager;
  let Some(window) = app.get_webview_window("main") else { return Ok(()) };
  window.with_webview(|webview| unsafe {
    use objc2::{msg_send, runtime::AnyObject};
    let view = &*(webview.inner() as *const AnyObject);
    let scroll: *mut AnyObject = msg_send![view, scrollView];
    let _: () = msg_send![scroll, setBounces: true];
    let _: () = msg_send![scroll, setAlwaysBounceVertical: true];
    let _: () = msg_send![view, setAllowsBackForwardNavigationGestures: true];
  })
}

#[cfg(target_os = "ios")]
const LAUNCH_VIEW: isize = 0x4c41;

// iOS removes the launch screen before the page has painted, which showed an empty screen in
// between. A copy lies over everything (the native tab bar too) until the page calls
// launch_ready, 3 seconds at most so a stuck page can never hide behind it (Android:
// MainActivity's onCreate).
#[cfg(target_os = "ios")]
fn hold_launch_screen(app: &tauri::App) -> tauri::Result<()> {
  use tauri::Manager;
  let Some(window) = app.get_webview_window("main") else { return Ok(()) };
  window.with_webview(|webview| unsafe {
    use objc2::{class, msg_send, runtime::{AnyObject, NSObject}, sel};
    use objc2_foundation::{NSRect, NSString};
    let view = &*(webview.inner() as *const AnyObject);
    let name = NSString::from_str("LaunchScreen");
    let none: Option<&NSObject> = None;
    let storyboard: *mut AnyObject = msg_send![class!(UIStoryboard), storyboardWithName: &*name, bundle: none];
    let controller: *mut AnyObject = msg_send![storyboard, instantiateInitialViewController];
    let launch: *mut AnyObject = msg_send![controller, view];
    let bounds: NSRect = msg_send![view, bounds];
    let _: () = msg_send![launch, setFrame: bounds];
    let _: () = msg_send![launch, setAutoresizingMask: 18usize]; // flexible width and height
    let _: () = msg_send![launch, setTag: LAUNCH_VIEW];
    // Stays as iOS showed it when set_appearance then picks the other one for the app.
    let traits: *mut AnyObject = msg_send![view, traitCollection];
    let style: isize = msg_send![traits, userInterfaceStyle];
    let _: () = msg_send![launch, setOverrideUserInterfaceStyle: style];
    let win: *mut AnyObject = msg_send![view, window];
    let host = if win.is_null() { view } else { &*win };
    let _: () = msg_send![host, addSubview: launch];
    let _: () = msg_send![launch, performSelector: sel!(removeFromSuperview), withObject: none, afterDelay: 3.0f64];
  })
}

// The page has painted its first frame.
#[tauri::command]
fn launch_ready(window: tauri::WebviewWindow) -> Result<(), String> {
  #[cfg(target_os = "ios")]
  window
    .with_webview(|webview| unsafe {
      use objc2::{msg_send, runtime::AnyObject};
      let view = &*(webview.inner() as *const AnyObject);
      let win: *mut AnyObject = msg_send![view, window];
      let host = if win.is_null() { view } else { &*win };
      let launch: *mut AnyObject = msg_send![host, viewWithTag: LAUNCH_VIEW];
      if !launch.is_null() {
        let _: () = msg_send![launch, removeFromSuperview];
      }
    })
    .map_err(|e| e.to_string())?;
  #[cfg(not(target_os = "ios"))]
  let _ = window;
  Ok(())
}

// iOS: the page stops bouncing (so it can't pull to refresh) while a sheet is open;
// CSS overflow:hidden already stops it scrolling. Not setScrollEnabled: that also
// freezes the sheet's own scroller, cutting off sheets taller than the screen.
#[tauri::command]
fn set_page_scroll(window: tauri::WebviewWindow, enabled: bool) -> Result<(), String> {
  #[cfg(target_os = "ios")]
  window
    .with_webview(move |webview| unsafe {
      use objc2::{msg_send, runtime::AnyObject};
      let view = &*(webview.inner() as *const AnyObject);
      let scroll: *mut AnyObject = msg_send![view, scrollView];
      let _: () = msg_send![scroll, setBounces: enabled];
      let _: () = msg_send![scroll, setAlwaysBounceVertical: enabled];
    })
    .map_err(|e| e.to_string())?;
  #[cfg(not(target_os = "ios"))]
  let _ = (window, enabled);
  Ok(())
}

// The in-app Appearance choice for native UI on iOS: status bar text, the tab bar,
// the keyboard. Tauri's setTheme doesn't reach iOS. "light" | "dark" | "system".
// Also paints the native backdrop (window, webview, overscroll) in the page colour.
#[tauri::command]
fn set_appearance(window: tauri::WebviewWindow, pref: String, dark: bool) -> Result<(), String> {
  #[cfg(target_os = "ios")]
  window
    .with_webview(move |webview| unsafe {
      use objc2::{class, msg_send, runtime::AnyObject};
      let view = &*(webview.inner() as *const AnyObject);
      let win: *mut AnyObject = msg_send![view, window];
      // theme.js PAGE: #f6f6f8 light, #000000 dark.
      let (r, g, b) = if dark { (0x00, 0x00, 0x00) } else { (0xf6, 0xf6, 0xf8) };
      let page: *mut AnyObject = msg_send![class!(UIColor), colorWithRed: r as f64 / 255.0, green: g as f64 / 255.0, blue: b as f64 / 255.0, alpha: 1.0f64];
      let _: () = msg_send![view, setBackgroundColor: page];
      let _: () = msg_send![view, setUnderPageBackgroundColor: page];
      let scroll: *mut AnyObject = msg_send![view, scrollView];
      let _: () = msg_send![scroll, setBackgroundColor: page];
      // UIUserInterfaceStyle: 0 unspecified (follow the system), 1 light, 2 dark.
      let style: isize = match pref.as_str() { "light" => 1, "dark" => 2, _ => 0 };
      if !win.is_null() {
        let _: () = msg_send![win, setOverrideUserInterfaceStyle: style];
        let _: () = msg_send![win, setBackgroundColor: page];
      }
    })
    .map_err(|e| e.to_string())?;
  #[cfg(not(target_os = "ios"))]
  let _ = (window, pref, dark);
  Ok(())
}

#[tauri::command]
fn reader_display(open: bool, orientation: i32) {
  #[cfg(target_os = "ios")]
  {
    extern "C" {
      fn crosspoint_reader(open: bool, orientation: i32);
    }
    unsafe { crosspoint_reader(open, orientation) }
  }
  #[cfg(not(target_os = "ios"))]
  { let _ = (open, orientation); }
}

#[tauri::command]
fn reader_is_duo() -> bool {
  #[cfg(target_os = "ios")]
  {
    extern "C" { fn crosspoint_reader_is_duo() -> bool; }
    unsafe { crosspoint_reader_is_duo() }
  }
  #[cfg(not(target_os = "ios"))]
  { false }
}
