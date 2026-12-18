//! iOS home screen widget data: the app hands over the current book and
//! stats, and this writes them into the App Group container the WidgetKit
//! extension (gen/apple/CrossPointWidget) reads. Android uses a JS bridge in
//! MainActivity instead; elsewhere there's no widget, so this is a no-op.

#[tauri::command]
pub fn update_widget(json: String, cover: String, images_only: bool) -> Result<(), String> {
  #[cfg(target_os = "ios")]
  {
    let mut json = json;
    use base64::{engine::general_purpose::STANDARD, Engine};
    use std::os::fd::AsRawFd;
    let dir = group_dir().ok_or("App Group container unavailable")?;
    // Shared with the extension. Its refresh checks the old snapshot under this
    // lock before publishing, so a request finishing after logout cannot revive it.
    extern "C" { fn flock(fd: i32, operation: i32) -> i32; }
    struct Lock(std::fs::File);
    impl Drop for Lock {
      fn drop(&mut self) { unsafe { flock(self.0.as_raw_fd(), 8); } }
    }
    let file = std::fs::OpenOptions::new().create(true).truncate(false).read(true).write(true).open(dir.join("widget.lock")).map_err(|e| e.to_string())?;
    if unsafe { flock(file.as_raw_fd(), 2) } != 0 { return Err("Widget snapshot lock unavailable".into()); }
    let guard = Lock(file);
    let cover_path = dir.join("cover.png");
    let mut incoming = serde_json::from_str::<serde_json::Value>(&json).map_err(|e| e.to_string())?;
    let previous = std::fs::read(dir.join("widget.json")).ok()
      .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok());
    let mut matching_image_cover = false;
    if images_only {
      let Some(mut latest) = previous.clone() else { return Ok(()); };
      matching_image_cover = !cover.is_empty() && matching_cover(&incoming, &latest);
      let changed_goals = merge_goal_images(&incoming, &mut latest);
      if !matching_image_cover && !changed_goals { return Ok(()); }
      incoming = latest;
    } else if let Some(old) = &previous { retain_goal_covers(&mut incoming, old); }
    json = serde_json::to_string(&incoming).map_err(|e| e.to_string())?;
    if images_only {
      if matching_image_cover {
        let temp = dir.join("cover.tmp");
        std::fs::write(&temp, STANDARD.decode(cover).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        std::fs::rename(temp, cover_path).map_err(|e| e.to_string())?;
      }
    } else if cover.is_empty() {
      // An offline app update may have no image bytes. Keep the saved cover
      // only when its account, document and exact URL still identify this book.
      let same_cover = previous.as_ref().is_some_and(|old| matching_cover(&incoming, old));
      if !same_cover { let _ = std::fs::remove_file(cover_path); }
    } else {
      let temp = dir.join("cover.tmp");
      std::fs::write(&temp, STANDARD.decode(cover).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
      std::fs::rename(temp, cover_path).map_err(|e| e.to_string())?;
    }
    let temp = dir.join("widget.tmp");
    std::fs::write(&temp, json).map_err(|e| e.to_string())?;
    std::fs::rename(temp, dir.join("widget.json")).map_err(|e| e.to_string())?;
    drop(guard);
    // Redraw now rather than at the widget's next scheduled refresh.
    unsafe { crosspoint_reload_widgets() };
  }
  #[cfg(not(target_os = "ios"))]
  let _ = (json, cover, images_only);
  Ok(())
}

#[cfg(any(target_os = "ios", test))]
fn retain_goal_covers(incoming: &mut serde_json::Value, previous: &serde_json::Value) {
  let same_account = ["server", "username"].iter().all(|key|
    incoming["session"][*key].is_string() && incoming["session"][*key] == previous["session"][*key]);
  if !same_account { return; }
  let Some(covers) = incoming["goal_covers"].as_array_mut() else { return; };
  let Some(saved) = previous["goal_covers"].as_array() else { return; };
  for cover in covers {
    if cover["image"].as_str().is_some_and(|s| !s.is_empty()) { continue; }
    if let Some(old) = saved.iter().find(|old|
      old["document"].is_string() && old["document"] == cover["document"] &&
      old["cover_url"].is_string() && old["cover_url"] == cover["cover_url"] &&
      old["image"].as_str().is_some_and(|s| !s.is_empty())) {
      cover["image"] = old["image"].clone();
    }
  }
}

#[cfg(any(target_os = "ios", test))]
fn merge_goal_images(incoming: &serde_json::Value, latest: &mut serde_json::Value) -> bool {
  let same_account = ["server", "username"].iter().all(|key|
    incoming["session"][*key].is_string() && incoming["session"][*key] == latest["session"][*key]);
  if !same_account { return false; }
  let Some(images) = incoming["goal_covers"].as_array() else { return false; };
  let Some(covers) = latest["goal_covers"].as_array_mut() else { return false; };
  let mut changed = false;
  for cover in covers {
    if let Some(image) = images.iter().find(|image|
      image["document"].is_string() && image["document"] == cover["document"] &&
      image["cover_url"].is_string() && image["cover_url"] == cover["cover_url"] &&
      image["image"].as_str().is_some_and(|value| !value.is_empty())) {
      if cover["image"] != image["image"] {
        cover["image"] = image["image"].clone();
        changed = true;
      }
    }
  }
  changed
}

#[cfg(target_os = "ios")]
extern "C" {
  // gen/apple/Sources/crosspoint-sync-app/WidgetReload.swift
  fn crosspoint_reload_widgets();
}

#[cfg(target_os = "ios")]
#[allow(unused_unsafe)]
pub(crate) fn group_dir() -> Option<std::path::PathBuf> {
  use objc2_foundation::{NSFileManager, NSString};
  let manager = unsafe { NSFileManager::defaultManager() };
  let url = unsafe { manager.containerURLForSecurityApplicationGroupIdentifier(&NSString::from_str("group.com.crosspointreader.sync")) }?;
  let path = unsafe { url.path() }?;
  Some(path.to_string().into())
}

/// Credential-free offline data in private Application Support storage, read by
/// App Intents in the main app process (no App Group entitlement required). Writes are atomic so
/// Shortcuts never sees a partially written library. `None` clears it on logout.
#[tauri::command]
pub fn update_shortcuts(app: tauri::AppHandle, json: Option<String>) -> Result<(), String> {
  #[cfg(target_os = "ios")]
  {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let dir = crate::shortcuts_cache::snapshot_dir(&app_data);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    crate::shortcuts_cache::publish(&dir, json.as_deref()).map_err(|e| e.to_string())?;
  }
  #[cfg(not(target_os = "ios"))]
  let _ = (app, json);
  Ok(())
}

// Kept independent of the iOS filesystem so identity boundaries are testable.
#[cfg(any(target_os = "ios", test))]
fn matching_cover(incoming: &serde_json::Value, previous: &serde_json::Value) -> bool {
  // Credentials can rotate without changing the account that owns the image.
  ["server", "username"].iter().all(|key|
    incoming["session"][*key].is_string() && incoming["session"][*key] == previous["session"][*key]) &&
    ["book_document", "cover_url"].iter().all(|key|
      !incoming[*key].is_null() && incoming[*key] == previous[*key])
}

#[cfg(test)]
mod cover_tests {
  use super::{matching_cover, merge_goal_images, retain_goal_covers};
  use serde_json::json;

  #[test]
  fn retains_only_the_exact_account_book_and_cover() {
    let saved = json!({"session": {"server": "https://sync.test", "username": "reader", "key": "secret"},
      "book_document": "book-a", "cover_url": "https://covers.test/a.jpg", "percent": 40});
    let mut updated = saved.clone();
    updated["percent"] = json!(50);
    assert!(matching_cover(&updated, &saved));
    updated["session"]["key"] = json!("rotated-secret");
    assert!(matching_cover(&updated, &saved), "password rotation keeps the same cover");
    for (key, value) in [("book_document", json!("book-b")), ("cover_url", json!("https://covers.test/fixed.jpg")),
      ("session", json!({"server": "https://sync.test", "username": "other", "key": "secret"})),
      ("session", json!({"server": "https://other.test", "username": "reader", "key": "secret"}))] {
      let mut changed = updated.clone();
      changed[key] = value;
      assert!(!matching_cover(&changed, &saved), "changed {key}");
    }
    for key in ["session", "book_document", "cover_url"] {
      let mut cleared = updated.clone();
      cleared.as_object_mut().unwrap().remove(key);
      assert!(!matching_cover(&cleared, &saved), "missing {key}");
      assert!(!matching_cover(&saved, &cleared), "legacy missing {key}");
    }
    assert!(!matching_cover(&json!({}), &saved));
  }

  #[test]
  fn retains_goal_images_only_for_matching_account_document_and_url() {
    let saved = json!({"session":{"server":"https://sync.test","username":"reader"},
      "goal_covers":[{"document":"a","cover_url":"https://covers.test/a.jpg","image":"old"}]});
    let mut incoming = json!({"session":{"server":"https://sync.test","username":"reader"},
      "goal_covers":[{"document":"a","cover_url":"https://covers.test/a.jpg","image":""},
        {"document":"a","cover_url":"https://covers.test/new.jpg","image":""}]});
    retain_goal_covers(&mut incoming, &saved);
    assert_eq!(incoming["goal_covers"][0]["image"], "old");
    assert_eq!(incoming["goal_covers"][1]["image"], "");
    incoming["session"]["username"] = json!("other");
    incoming["goal_covers"][0]["image"] = json!("");
    retain_goal_covers(&mut incoming, &saved);
    assert_eq!(incoming["goal_covers"][0]["image"], "");
  }

  #[test]
  fn late_image_update_only_fills_matching_covers_in_the_latest_snapshot() {
    let incoming = json!({"session":{"server":"https://sync.test","username":"reader"},
      "goal_covers":[{"document":"a","cover_url":"https://covers.test/a.jpg","image":"new-a"},
        {"document":"b","cover_url":"https://covers.test/old-b.jpg","image":"stale-b"}]});
    let mut latest = json!({"session":{"server":"https://sync.test","username":"reader"},"percent":80,
      "goal_covers":[{"document":"a","cover_url":"https://covers.test/a.jpg","image":""},
        {"document":"b","cover_url":"https://covers.test/new-b.jpg","image":"current-b"}]});
    assert!(merge_goal_images(&incoming, &mut latest));
    assert_eq!(latest["percent"], 80);
    assert_eq!(latest["goal_covers"][0]["image"], "new-a");
    assert_eq!(latest["goal_covers"][1]["image"], "current-b");
    latest["session"]["username"] = json!("other");
    assert!(!merge_goal_images(&incoming, &mut latest));
  }
}
