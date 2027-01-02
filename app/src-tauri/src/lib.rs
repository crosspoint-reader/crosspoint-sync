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
    .setup(|app| {
      books::drop_unfinished_fonts(app.handle());
      #[cfg(target_os = "ios")]
      native_scroll(app)?;
      #[cfg(target_os = "ios")]
      show_splash(app)?;
      #[cfg(target_os = "ios")]
      refresh::install(app)?;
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
      books::epub_details,
      books::planned_download_name,
      books::send_download,
      books::send_bytes,
      books::keep_book,
      books::save_file,
      books::open_microblog,
      books::list_saved_fonts,
      books::save_font_file,
      books::read_font_file,
      books::list_system_fonts,
      books::read_system_font,
      books::delete_saved_font,
      widget::update_widget,
      widget::update_shortcuts,
      set_appearance,
      launch_ready,
      supports_native_chrome,
      reader_display,
      reader_selection,
      reader_is_duo,
      set_page_scroll,
      present_sheet,
      dismiss_sheet,
      page_search,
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

// gen/apple/Sources/crosspoint-sync-app/Splash.swift
#[cfg(target_os = "ios")]
extern "C" {
  fn crosspoint_show_splash(webview: *const std::ffi::c_void);
  fn crosspoint_hide_splash();
}

#[cfg(target_os = "ios")]
fn show_splash(app: &tauri::App) -> tauri::Result<()> {
  use tauri::Manager;
  let Some(window) = app.get_webview_window("main") else { return Ok(()) };
  window.with_webview(|webview| unsafe { crosspoint_show_splash(webview.inner() as _) })
}

// The page has painted its first frame.
#[tauri::command]
fn launch_ready() {
  #[cfg(target_os = "ios")]
  unsafe { crosspoint_hide_splash() }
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

// gen/apple/Sources/crosspoint-sync-app/NativeSheet.swift. Called only where supports_native_chrome.
#[tauri::command]
fn present_sheet(window: tauri::WebviewWindow, sheet: String) -> Result<(), String> {
  #[cfg(target_os = "ios")]
  {
    extern "C" { fn crosspoint_present_sheet(webview: *const std::ffi::c_void, json: *const std::ffi::c_char); }
    let json = std::ffi::CString::new(sheet).map_err(|e| e.to_string())?;
    window
      .with_webview(move |webview| unsafe { crosspoint_present_sheet(webview.inner() as _, json.as_ptr()) })
      .map_err(|e| e.to_string())?;
  }
  #[cfg(not(target_os = "ios"))]
  let _ = (window, sheet);
  Ok(())
}

#[tauri::command]
fn dismiss_sheet(window: tauri::WebviewWindow, id: String) -> Result<(), String> {
  #[cfg(target_os = "ios")]
  {
    extern "C" { fn crosspoint_dismiss_sheet(id: *const std::ffi::c_char); }
    let id = std::ffi::CString::new(id).map_err(|e| e.to_string())?;
    window.with_webview(move |_| unsafe { crosspoint_dismiss_sheet(id.as_ptr()) }).map_err(|e| e.to_string())?;
  }
  #[cfg(not(target_os = "ios"))]
  let _ = (window, id);
  Ok(())
}

// The search in the top bar on iOS (see PageSearch.swift); None takes it away.
#[tauri::command]
fn page_search(window: tauri::WebviewWindow, search: Option<String>) -> Result<(), String> {
  #[cfg(target_os = "ios")]
  {
    extern "C" { fn crosspoint_page_search(webview: *const std::ffi::c_void, json: *const std::ffi::c_char); }
    let json = search.map(std::ffi::CString::new).transpose().map_err(|e| e.to_string())?;
    window
      .with_webview(move |webview| unsafe {
        crosspoint_page_search(webview.inner() as _, json.as_ref().map_or(std::ptr::null(), |j| j.as_ptr()))
      })
      .map_err(|e| e.to_string())?;
  }
  #[cfg(not(target_os = "ios"))]
  let _ = (window, search);
  Ok(())
}

// The in-app Appearance choice for native UI on iOS: status bar text, the tab bar,
// the keyboard. Tauri's setTheme doesn't reach iOS. "light" | "dark" | "system".
// Also paints the native backdrop (window, webview, overscroll) in the page colour. paper: the brightness
// of an open book's paper, only for the page itself: what opens over it, as the file picker, keeps the app's.
#[tauri::command]
fn set_appearance(window: tauri::WebviewWindow, pref: String, paper: Option<String>, page: String) -> Result<(), String> {
  #[cfg(target_os = "ios")]
  extern "C" { fn crosspoint_follow_appearance(webview: *const std::ffi::c_void); } // Reader.swift
  #[cfg(target_os = "ios")]
  window
    .with_webview(move |webview| unsafe {
      use objc2::{class, msg_send, runtime::AnyObject};
      let view = &*(webview.inner() as *const AnyObject);
      let win: *mut AnyObject = msg_send![view, window];
      // #rrggbb
      let rgb = u32::from_str_radix(page.trim_start_matches('#'), 16).unwrap_or(0);
      let part = |shift: u32| (rgb >> shift & 0xff) as f64 / 255.0;
      let page: *mut AnyObject = msg_send![class!(UIColor), colorWithRed: part(16), green: part(8), blue: part(0), alpha: 1.0f64];
      let _: () = msg_send![view, setBackgroundColor: page];
      let _: () = msg_send![view, setUnderPageBackgroundColor: page];
      let scroll: *mut AnyObject = msg_send![view, scrollView];
      let _: () = msg_send![scroll, setBackgroundColor: page];
      // UIUserInterfaceStyle: 0 unspecified (follow the system), 1 light, 2 dark.
      let style = |name: &str| -> isize { match name { "light" => 1, "dark" => 2, _ => 0 } };
      if !win.is_null() {
        let _: () = msg_send![win, setOverrideUserInterfaceStyle: style(&pref)];
        let root: *mut AnyObject = msg_send![win, rootViewController];
        let _: () = msg_send![root, setOverrideUserInterfaceStyle: style(paper.as_deref().unwrap_or_default())];
        let _: () = msg_send![win, setBackgroundColor: page];
        crosspoint_follow_appearance(webview.inner() as _);
      }
    })
    .map_err(|e| e.to_string())?;
  #[cfg(not(target_os = "ios"))]
  let _ = (window, pref, paper, page);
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
fn reader_selection(clipping: i32) -> bool {
  #[cfg(target_os = "ios")]
  {
    extern "C" { fn crosspoint_reader_selection(clipping: i32) -> bool; }
    unsafe { crosspoint_reader_selection(clipping) }
  }
  #[cfg(not(target_os = "ios"))]
  { let _ = clipping; false }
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
