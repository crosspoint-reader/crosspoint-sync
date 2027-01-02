//! OPDS browsing, downloads, and sending books to a CrossPoint reader.
//! Download naming and extension resolution follow common-stacks.

use crate::opds::{self, feed::Feed, Auth};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::ipc::{Channel, InvokeBody, Request};
use tauri::{AppHandle, Manager};
use unicode_normalization::UnicodeNormalization;

type Res<T> = Result<T, String>;
fn err(e: impl std::fmt::Display) -> String {
  format!("{e:#}") // with the cause: connection.js looks for a lost connection in it
}

/// What we know about a downloaded file (from the catalog entry it came from).
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct BookMeta {
  pub title: String,
  pub author: Option<String>,
  pub cover: Option<String>,
  pub source: Option<String>,
  /// The library book a file kept from Files belongs to.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub document: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct Download {
  pub name: String,
  pub size: u64,
  pub added_ms: u64,
  pub meta: Option<BookMeta>,
}

#[derive(Clone, Serialize)]
#[serde(tag = "stage", rename_all = "snake_case")]
pub enum Progress {
  Downloading { done: u64, total: Option<u64> },
  Uploading,
}

// Desktop: a visible folder under ~/Books. Mobile: the app's own storage.
fn books_dir(app: &AppHandle) -> Res<PathBuf> {
  let p = app.path();
  let dir = if cfg!(any(target_os = "ios", target_os = "android")) {
    p.app_data_dir().map_err(err)?.join("Books")
  } else {
    p.home_dir().map_err(err)?.join("Books").join("CrossPoint Sync")
  };
  fs::create_dir_all(&dir).map_err(err)?;
  Ok(dir)
}

const INDEX: &str = ".crosspoint-sync.json";

fn read_index(dir: &PathBuf) -> HashMap<String, BookMeta> {
  fs::read(dir.join(INDEX)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

// Downloads and kept files run as async commands at the same time; one change at a time keeps every entry.
static INDEX_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn update_index(dir: &PathBuf, change: impl FnOnce(&mut HashMap<String, BookMeta>)) -> Res<()> {
  let _lock = INDEX_LOCK.lock().unwrap_or_else(|e| e.into_inner());
  let mut index = read_index(dir);
  change(&mut index);
  fs::write(dir.join(INDEX), serde_json::to_vec_pretty(&index).map_err(err)?).map_err(err)
}

/// Name the library book a kept file belongs to, keeping its catalog cover and source.
fn remember_book(index: &mut HashMap<String, BookMeta>, name: &str, title: String, author: Option<String>, document: Option<String>) {
  let meta = index.entry(name.to_string()).or_default();
  meta.title = title;
  meta.author = author;
  meta.document = document;
}

/// Keep a name inside the books folder (no separators or `..`).
fn safe_name(name: &str) -> Res<String> {
  let clean = sanitize_filename::sanitize(name);
  if clean.is_empty() || clean.starts_with('.') {
    return Err("invalid file name".into());
  }
  Ok(clean)
}

#[tauri::command]
pub async fn opds_feed(url: String, auth: Option<Auth>) -> Res<Feed> {
  opds::fetch_feed(&auth.unwrap_or_default(), &url).await.map_err(err)
}

#[tauri::command]
pub async fn opds_search(url: String, query: String, auth: Option<Auth>, template: Option<String>) -> Res<Feed> {
  opds::search(&auth.unwrap_or_default(), &url, &query, template.as_deref()).await.map_err(err)
}

#[tauri::command]
pub async fn opds_image(url: String, auth: Option<Auth>) -> Res<String> {
  opds::image(&auth.unwrap_or_default(), &url).await.map_err(err)
}

#[tauri::command]
pub async fn download_book(
  app: AppHandle,
  url: String,
  // The name to save under; by default the server or the entry gives it.
  name: Option<String>,
  mime: Option<String>,
  auth: Option<Auth>,
  meta: BookMeta,
  on_progress: Channel<Progress>,
) -> Res<Download> {
  // Throttle progress to every 64 KiB so fast downloads don't flood IPC.
  let mut last = 0;
  let (bytes, ct, cd) = opds::download(&auth.unwrap_or_default(), &url, |done, total| {
    if total.is_some_and(|t| done >= t) || done - last >= 64 * 1024 {
      last = done;
      let _ = on_progress.send(Progress::Downloading { done, total });
    }
  })
  .await
  .map_err(err)?;

  let name = match name {
    Some(name) => safe_name(&name)?,
    None => download_name(&url, mime.as_deref(), ct.as_deref(), cd.as_deref(), &meta),
  };
  let dir = books_dir(&app)?;
  let name = unique_name(&dir, &name);
  fs::write(dir.join(&name), &bytes).map_err(err)?;
  update_index(&dir, |index| { index.insert(name.clone(), meta.clone()); })?;
  Ok(Download { name, size: bytes.len() as u64, added_ms: now_ms(), meta: Some(meta) })
}

#[tauri::command]
pub fn list_downloads(app: AppHandle) -> Res<Vec<Download>> {
  let dir = books_dir(&app)?;
  let index = read_index(&dir);
  let mut out = Vec::new();
  for entry in fs::read_dir(&dir).map_err(err)?.flatten() {
    let name = entry.file_name().to_string_lossy().to_string();
    let Ok(md) = entry.metadata() else { continue };
    if name.starts_with('.') || !md.is_file() {
      continue;
    }
    let added_ms = md
      .modified()
      .ok()
      .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
      .map_or(0, |d| d.as_millis() as u64);
    out.push(Download { meta: index.get(&name).cloned(), name, size: md.len(), added_ms });
  }
  out.sort_by(|a, b| b.added_ms.cmp(&a.added_ms));
  Ok(out)
}

#[tauri::command]
pub fn delete_download(app: AppHandle, name: String) -> Res<()> {
  let dir = books_dir(&app)?;
  let name = safe_name(&name)?;
  fs::remove_file(dir.join(&name)).map_err(err)?;
  update_index(&dir, |index| { index.remove(&name); })?;
  Ok(())
}

/// Read a downloaded book for optimization in the WebView. Leave the saved original intact.
#[tauri::command]
pub async fn read_download(app: AppHandle, name: String) -> Res<tauri::ipc::Response> {
  let name = safe_name(&name)?;
  let bytes = fs::read(books_dir(&app)?.join(name)).map_err(err)?;
  Ok(tauri::ipc::Response::new(bytes))
}

/// An EPUB on this phone. id: its entry in Send's queue, else it is a download.
fn open_epub(app: &AppHandle, name: &str, id: Option<String>) -> Res<std::io::BufReader<fs::File>> {
  let path = match id {
    Some(id) => crate::import_store::path(&crate::imports::queue_dir(app)?, &id).map_err(err)?,
    None => books_dir(app)?.join(safe_name(name)?),
  };
  Ok(std::io::BufReader::new(fs::File::open(path).map_err(err)?))
}

/// [title, author] inside an EPUB on this phone, null without a title.
#[tauri::command]
pub async fn epub_details(app: AppHandle, name: String, id: Option<String>) -> Res<Option<(String, String)>> {
  let file = open_epub(&app, &name, id)?;
  tauri::async_runtime::spawn_blocking(move || crate::epub_name::details(file)).await.map_err(err)
}

/// The cover inside an EPUB on this phone, empty when it has none.
#[tauri::command]
pub async fn epub_cover(app: AppHandle, name: String, id: Option<String>) -> Res<tauri::ipc::Response> {
  let file = open_epub(&app, &name, id)?;
  let cover = tauri::async_runtime::spawn_blocking(move || crate::epub_name::cover(file)).await.map_err(err)?;
  Ok(tauri::ipc::Response::new(cover.unwrap_or_default()))
}

/// Resolve the same metadata filename that a downloaded EPUB would use on the reader.
#[tauri::command]
pub async fn planned_download_name(app: AppHandle, name: String, rename: bool) -> Res<String> {
  let name = safe_name(&name)?;
  if !rename { return Ok(name.nfc().collect()); }
  tauri::async_runtime::spawn_blocking(move || {
    let bytes = fs::read(books_dir(&app)?.join(&name)).map_err(err)?;
    Ok(upload_filename(&name, &bytes, true))
  }).await.map_err(err)?
}

/// Send a downloaded book without optimization.
#[tauri::command]
pub async fn send_download(
  app: AppHandle,
  name: String,
  base: String,
  folder: String,
  rename: Option<bool>,
  on_progress: Channel<Progress>,
) -> Res<String> {
  let name = safe_name(&name)?;
  let bytes = fs::read(books_dir(&app)?.join(&name)).map_err(err)?;
  send(&base, &folder, &name, bytes, rename.unwrap_or(false), Some(on_progress)).await
}

/// Raw IPC body bytes. Android's WebView can't expose request bodies to the IPC
/// protocol, so Tauri JSON-encodes the message there; the app sends base64 text
/// (ipcBytes in api.js), and a plain byte array still works as a fallback.
pub(crate) fn body_bytes(request: &Request<'_>) -> Res<Vec<u8>> {
  use base64::{engine::general_purpose::STANDARD, Engine};
  match request.body() {
    InvokeBody::Raw(bytes) => Ok(bytes.clone()),
    InvokeBody::Json(serde_json::Value::String(b64)) => STANDARD.decode(b64).map_err(err),
    InvokeBody::Json(serde_json::Value::Array(items)) => items
      .iter()
      .map(|v| v.as_u64().and_then(|n| u8::try_from(n).ok()))
      .collect::<Option<Vec<u8>>>()
      .ok_or_else(|| "file bytes were not a byte array".into()),
    _ => Err("expected file bytes".into()),
  }
}

/// Keep a copy of an EPUB opened from the file picker, so its book page can open it again.
/// Body = raw bytes; x-name header = file name. Reopening the same file keeps one copy.
#[tauri::command]
pub async fn keep_book(app: AppHandle, request: Request<'_>) -> Res<String> {
  let header = |key: &str| request.headers().get(key).and_then(|v| v.to_str().ok()).and_then(urlencoding_decode).filter(|v| !v.is_empty());
  let name = safe_name(&header("x-name").ok_or("missing x-name")?)?;
  let bytes = body_bytes(&request)?;
  let dir = books_dir(&app)?;
  let name = copy_name(&dir, &name, &bytes);
  if !dir.join(&name).exists() {
    fs::write(dir.join(&name), &bytes).map_err(err)?;
  }
  // x-title / x-author / x-document: the library book this file belongs to, so it is found again by them.
  if let Some(title) = header("x-title") {
    update_index(&dir, |index| remember_book(index, &name, title, header("x-author"), header("x-document")))?;
  }
  Ok(name)
}

/// Send a file picked in the webview. Body = raw bytes; x-name / x-base /
/// x-folder / x-rename headers carry the rest (raw IPC avoids JSON-encoding MBs).
#[tauri::command]
pub async fn send_bytes(request: Request<'_>) -> Res<String> {
  let header = |k: &str| request.headers().get(k).and_then(|v| v.to_str().ok()).map(String::from);
  let decode = |v: Option<String>| v.and_then(|s| urlencoding_decode(&s)).ok_or("missing header");
  let name = decode(header("x-name"))?;
  let base = decode(header("x-base"))?;
  let folder = decode(header("x-folder"))?;
  let bytes = body_bytes(&request)?;
  let rename = header("x-rename").is_some_and(|v| v == "1");
  send(&base, &folder, &name, bytes, rename, None).await
}

#[tauri::command]
pub fn open_microblog(_app: AppHandle, text: String) -> Res<()> {
  #[cfg(target_os = "ios")]
  {
    use std::ffi::{c_char, CString};
    extern "C" {
      fn crosspoint_open_microblog(text: *const c_char);
    }

    let text = CString::new(text.replace('\0', "")).map_err(err)?;
    _app.run_on_main_thread(move || unsafe {
      crosspoint_open_microblog(text.as_ptr());
    }).map_err(err)?;
  }
  #[cfg(not(target_os = "ios"))]
  let _ = text;
  Ok(())
}

/// Save a generated file (share card PNG, clippings Markdown) to Downloads.
/// Body = raw bytes; x-name header = file name.
#[tauri::command]
pub async fn save_file(app: AppHandle, request: Request<'_>) -> Res<String> {
  let name = request
    .headers()
    .get("x-name")
    .and_then(|v| v.to_str().ok())
    .and_then(urlencoding_decode)
    .map(|n| sanitize_filename::sanitize(n))
    .filter(|n| !n.is_empty())
    .unwrap_or_else(|| "crosspoint-sync".into());
  let bytes = body_bytes(&request)?;
  // iOS: photos (PNG, JPEG) go to Photos; other files, including BMP sleep
  // screens, go as is to the app's Documents, which the Files app shows
  // (UIFileSharingEnabled). Android saves via MediaStore in JS.
  #[cfg(target_os = "ios")]
  {
    let lower = name.to_ascii_lowercase();
    if [".png", ".jpg", ".jpeg"].iter().any(|e| lower.ends_with(e)) {
      // Waits on Photos (and the permission prompt), so keep it off the async runtime.
      tauri::async_runtime::spawn_blocking(move || save_to_photos(&bytes)).await.map_err(err)??;
      return Ok("Photos".into());
    }
  }
  #[cfg(target_os = "ios")]
  let dir = app.path().document_dir().map_err(err)?;
  #[cfg(not(target_os = "ios"))]
  let dir = app.path().download_dir().map_err(err)?;
  let name = unique_name(&dir, &name);
  fs::write(dir.join(&name), bytes).map_err(err)?;
  Ok(dir.join(name).to_string_lossy().to_string())
}

#[cfg(target_os = "ios")]
fn save_to_photos(bytes: &[u8]) -> Res<()> {
  use std::ffi::{c_char, c_void, CStr};
  extern "C" {
    // PhotoSave.swift: nil when saved, else a malloc'd message.
    fn crosspoint_save_image_to_photos(bytes: *const u8, len: usize) -> *mut c_char;
    fn free(ptr: *mut c_void);
  }
  let failure = unsafe { crosspoint_save_image_to_photos(bytes.as_ptr(), bytes.len()) };
  if failure.is_null() {
    return Ok(());
  }
  let message = unsafe { CStr::from_ptr(failure) }.to_string_lossy().into_owned();
  unsafe { free(failure.cast()) };
  Err(message)
}

fn upload_filename(name: &str, bytes: &[u8], rename: bool) -> String {
  let metadata_name = if rename && name.to_ascii_lowercase().ends_with(".epub") {
    crate::epub_name::metadata_filename(bytes)
  } else {
    None
  };
  // Match the reader's web uploader, including original-name and metadata fallback paths.
  metadata_name.as_deref().unwrap_or(name).nfc().collect()
}

fn upload(url: &str, name: &str, bytes: Vec<u8>) -> Res<reqwest::RequestBuilder> {
  // Ten minutes, and more for a large book: it can go over slow Wi-Fi at 50 KB a second.
  let timeout = std::time::Duration::from_secs(600 + bytes.len() as u64 / 50_000);
  let part = reqwest::multipart::Part::bytes(bytes).file_name(name.to_string()).mime_str(mime_for(name)).map_err(err)?;
  Ok(reqwest::Client::new().post(url).multipart(reqwest::multipart::Form::new().part("file", part)).timeout(timeout))
}

// The reader takes one book at a time. The time of the next one starts when it is its turn.
static UPLOADING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn send(
  base: &str,
  folder: &str,
  name: &str,
  bytes: Vec<u8>,
  rename: bool,
  progress: Option<Channel<Progress>>,
) -> Res<String> {
  let emit = |p: Progress| {
    if let Some(ch) = &progress {
      let _ = ch.send(p);
    }
  };
  let name = upload_filename(name, &bytes, rename);
  let name = name.as_str();
  emit(Progress::Uploading);
  let url = format!("{}/upload?path={}", base.trim_end_matches('/'), urlencoding_encode(folder));
  let _turn = UPLOADING.lock().await;
  let resp = upload(&url, name, bytes)?
    .send()
    .await
    .map_err(|e| format!("Couldn't reach your reader: {}", e))?;
  if !resp.status().is_success() {
    let text = resp.text().await.unwrap_or_default();
    return Err(if text.to_ascii_lowercase().contains("already exists") {
      format!("Already on your reader: {name}")
    } else if text.trim().is_empty() {
      "Upload failed".into()
    } else {
      text.trim().to_string()
    });
  }
  Ok(name.to_string())
}

fn now_ms() -> u64 {
  SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

fn unique_name(dir: &PathBuf, name: &str) -> String {
  free_name(name, |c| !dir.join(c).exists())
}

/// The name of the copy that already has these bytes, else a free one.
fn copy_name(dir: &PathBuf, name: &str, bytes: &[u8]) -> String {
  free_name(name, |c| match fs::metadata(dir.join(c)) {
    Ok(m) => m.len() == bytes.len() as u64 && fs::read(dir.join(c)).is_ok_and(|saved| saved == bytes),
    Err(_) => true,
  })
}

/// `name`, or the first of "name (1)", "name (2)"... that `fits`.
fn free_name(name: &str, fits: impl Fn(&str) -> bool) -> String {
  let (stem, ext) = name.rsplit_once('.').unwrap_or((name, ""));
  std::iter::once(name.to_string())
    .chain((1..).map(|n| if ext.is_empty() { format!("{} ({})", stem, n) } else { format!("{} ({}).{}", stem, n, ext) }))
    .find(|c| fits(c))
    .unwrap()
}

fn download_name(url: &str, mime: Option<&str>, content_type: Option<&str>, disposition: Option<&str>, meta: &BookMeta) -> String {
  let format = mime.and_then(ext_from_mime);
  let response_format = content_type.and_then(ext_from_mime);
  let url_ext = ext_from_href(url);
  let acsm = [format, response_format, url_ext.as_deref()].contains(&Some("acsm"));
  // Preserve server names for kosync matching, including an existing uppercase suffix.
  if let Some(name) = disposition.and_then(disposition_filename).and_then(|n| safe_name(&n).ok()) {
    if acsm && !name.to_ascii_lowercase().ends_with(".acsm") {
      return format!("{name}.acsm");
    }
    return name;
  }
  let ext = if acsm { "acsm" } else { url_ext.as_deref().or(format).or(response_format).unwrap_or("bin") };
  let base = match meta.author.as_deref() {
    Some(a) if !a.is_empty() => format!("{} - {}", meta.title, a),
    _ => meta.title.clone(),
  };
  format!("{}.{ext}", sanitize_filename::sanitize(&base))
}

fn ext_from_href(href: &str) -> Option<String> {
  let path = href.split(['?', '#']).next().unwrap_or(href);
  let ext = path.rsplit('/').next()?.rsplit_once('.')?.1;
  (2..=5).contains(&ext.len()).then_some(()).filter(|_| ext.chars().all(|c| c.is_ascii_alphanumeric()))?;
  Some(ext.to_ascii_lowercase())
}

fn ext_from_mime(mime: &str) -> Option<&'static str> {
  match mime.split(';').next().unwrap_or("").trim().to_ascii_lowercase().as_str() {
    "application/epub+zip" => Some("epub"),
    "application/acsm" | "application/vnd.adobe.adept+xml" => Some("acsm"),
    "application/pdf" => Some("pdf"),
    "application/x-mobipocket-ebook" => Some("mobi"),
    "application/vnd.amazon.ebook" => Some("azw3"),
    "application/x-cbz" | "application/vnd.comicbook+zip" => Some("cbz"),
    "text/plain" => Some("txt"),
    "text/markdown" => Some("md"),
    _ => None,
  }
}

fn mime_for(name: &str) -> &'static str {
  match name.rsplit('.').next().map(|e| e.to_ascii_lowercase()).as_deref() {
    Some("epub") => "application/epub+zip",
    Some("txt") => "text/plain",
    Some("md") => "text/markdown",
    _ => "application/octet-stream",
  }
}

fn urlencoding_encode(s: &str) -> String {
  s.bytes()
    .map(|b| match b {
      b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => (b as char).to_string(),
      _ => format!("%{:02X}", b),
    })
    .collect()
}

pub(crate) fn urlencoding_decode(s: &str) -> Option<String> {
  let bytes = s.as_bytes();
  let mut out = Vec::with_capacity(bytes.len());
  let mut i = 0;
  while i < bytes.len() {
    if bytes[i] == b'%' {
      out.push(u8::from_str_radix(s.get(i + 1..i + 3)?, 16).ok()?);
      i += 3;
    } else {
      out.push(bytes[i]);
      i += 1;
    }
  }
  String::from_utf8(out).ok()
}

/// The filename from a Content-Disposition header, preferring RFC 5987 `filename*`.
fn disposition_filename(cd: &str) -> Option<String> {
  let params = || cd.split(';').filter_map(|p| p.split_once('=')).map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim()));
  let star = params()
    .find(|(k, _)| k == "filename*")
    .and_then(|(_, v)| v.split_once("''"))
    .and_then(|(_, v)| urlencoding_decode(v));
  star.or_else(|| params().find(|(k, _)| k == "filename").map(|(_, v)| v.trim_matches('"').to_string()))
    .filter(|n| !n.is_empty())
}

#[cfg(test)]
mod tests {
  use super::*;

  // app/src/connection.js reads this text.
  #[tokio::test]
  async fn a_connection_lost_during_the_answer_is_named_in_the_error() {
    use std::io::{Read, Write};
    let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/", server.local_addr().unwrap());
    std::thread::spawn(move || {
      let (mut socket, _) = server.accept().unwrap();
      let _ = socket.read(&mut [0; 1024]);
      let _ = socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/xml\r\nContent-Length: 100\r\n\r\n<feed>");
    });
    let error = opds::fetch_feed(&opds::Auth::None, &url).await.map(|_| ()).map_err(err).unwrap_err();
    assert!(error.starts_with("error decoding response body: ") && error.contains("error reading a body from connection"), "{error}");
  }

  #[test]
  fn upload_names_are_nfc_with_or_without_metadata_renaming() {
    for rename in [false, true] {
      // Invalid/missing metadata falls back to the original name, still normalized.
      for (input, expected) in [
        ("Cafe\u{301}.epub", "Café.epub"),
        ("\u{1112}\u{1161}\u{11ab}\u{1100}\u{1173}\u{11af}.EPUB", "한글.EPUB"),
        ("Café.epub", "Café.epub"),
        ("Dune.epub", "Dune.epub"),
        ("① ﬁ.epub", "① ﬁ.epub"), // NFC must preserve compatibility characters.
      ] {
        assert_eq!(upload_filename(input, &[], rename), expected);
      }
    }
  }

  #[test]
  fn a_large_book_gets_more_time_to_upload() {
    let seconds = |size| upload("http://reader/upload", "Dune.epub", vec![0; size]).unwrap().build().unwrap().timeout().unwrap().as_secs();
    assert_eq!([seconds(0), seconds(30_000_000), seconds(168_000_000)], [600, 1200, 3960]);
  }

  #[tokio::test]
  async fn a_book_waits_until_the_one_before_it_is_sent() {
    use std::io::{Read, Write};
    let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", server.local_addr().unwrap());
    let reader = std::thread::spawn(move || {
      let (mut first, _) = server.accept().unwrap();
      std::thread::sleep(std::time::Duration::from_millis(300));
      server.set_nonblocking(true).unwrap();
      let waited = server.accept().is_err();
      server.set_nonblocking(false).unwrap();
      let answer = |socket: &mut std::net::TcpStream| {
        let _ = socket.read(&mut [0; 4096]);
        socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
      };
      answer(&mut first);
      if waited { answer(&mut server.accept().unwrap().0) }
      waited
    });
    let _ = tokio::join!(send(&base, "/", "a.txt", vec![1], false, None), send(&base, "/", "b.txt", vec![1], false, None));
    assert!(reader.join().unwrap());
  }

  #[test]
  fn a_kept_file_shares_a_name_only_with_the_same_contents() {
    let dir = std::env::temp_dir().join(format!("crosspoint-copy-name-{}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    let keep = |bytes: &[u8]| {
      let name = copy_name(&dir, "Dune.epub", bytes);
      fs::write(dir.join(&name), bytes).unwrap();
      name
    };
    let names = [keep(b"one"), keep(b"two"), keep(b"three"), keep(b"two"), keep(b"one")];
    fs::remove_dir_all(&dir).unwrap();
    assert_eq!(names, ["Dune.epub", "Dune (1).epub", "Dune (2).epub", "Dune (1).epub", "Dune.epub"]);
  }

  #[test]
  fn a_family_of_fonts_is_replaced_whole_or_not_at_all() {
    let dir = std::env::temp_dir().join(format!("crosspoint-fonts-{}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    let files = || {
      let mut all: Vec<_> = fs::read_dir(&dir).unwrap().flatten().map(|f| (f.file_name().into_string().unwrap(), fs::read(f.path()).unwrap_or_default())).collect();
      all.sort();
      all
    };
    let file = |name: &str, bytes: &[u8]| (name.to_string(), bytes.to_vec());
    let old = [file("Bold.ttf", b"old"), file("Regular.ttf", b"old")];
    stage_font(&dir, "Regular.ttf", b"old", true, false).unwrap();
    stage_font(&dir, "Bold.ttf", b"old", false, true).unwrap();
    assert_eq!(files(), old);
    // A name in a folder that isn't there fails as a full disk does.
    stage_font(&dir, "Regular.ttf", b"new", true, false).unwrap();
    assert!(stage_font(&dir, "missing/Bold.ttf", b"new", false, true).is_err());
    assert_eq!(files(), old);
    // The app was closed after the first file, so the next save starts over.
    stage_font(&dir, "Regular.ttf", b"new", true, false).unwrap();
    stage_font(&dir, "Bold.ttf", b"new", true, true).unwrap();
    assert_eq!(files(), [file("Bold.ttf", b"new"), file("Regular.ttf", b"old")]);
    // Closed while they were put in place.
    fs::create_dir(dir.join(".ready")).unwrap();
    fs::write(dir.join(".ready/Regular.ttf"), b"new").unwrap();
    finish_font(&dir).unwrap();
    assert_eq!(files(), [file("Bold.ttf", b"new"), file("Regular.ttf", b"new")]);
    fs::remove_dir_all(&dir).unwrap();
  }

  #[test]
  fn only_fonts_with_the_alphabet_are_for_books() {
    let fonts = Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/epub/fonts");
    for file in ["noto_serif_regular.ttf", "open_dyslexic_regular.otf"] {
      assert_eq!(has_letters(&fs::read(fonts.join(file)).unwrap()), Some(true), "{file}");
    }
    // One table, with one map of one range of characters.
    let font = |map: &[u8]| [b"\0\x01\0\0\0\x01\0\0\0\0\0\0cmap\0\0\0\0\0\0\0\x1c\0\0\0\0\0\0\0\x01\0\x03\0\x01\0\0\0\x0c", map].concat();
    let range = |first: u8, last: u8| [b"\0\x0c\0\0\0\0\0\0\0\0\0\0\0\0\0\x01\0\0\0".as_slice(), &[first, 0, 0, 0, last, 0, 0, 0, 1]].concat();
    assert_eq!(has_letters(&font(&range(b' ', b'~'))), Some(true));
    assert_eq!(has_letters(&font(&range(b'0', b'9'))), Some(false)); // AndroidClock.ttf
    // The other kind of map: one range from space to ~, with the glyph of each character in a list.
    let listed = |has: fn(u8) -> bool| {
      let glyphs: Vec<u8> = (b' '..=b'~').flat_map(|c| [0, has(c) as u8]).collect();
      font(&[b"\0\x04\0\0\0\0\0\x02\0\0\0\0\0\0\0~\0\0\0 \0\0\0\x02".as_slice(), &glyphs].concat())
    };
    assert_eq!(has_letters(&listed(|_| true)), Some(true));
    assert_eq!(has_letters(&listed(|c| c.is_ascii_digit())), Some(false));
    assert_eq!(has_letters(&font(b"\0\x0c")), Some(false));
    assert_eq!(has_letters(b"not a font"), None);
  }

  #[test]
  fn a_font_save_cut_short_leaves_nothing_behind() {
    let fonts = std::env::temp_dir().join(format!("crosspoint-unfinished-{}", std::process::id()));
    for file in ["New/.new/Regular.ttf", "Saved/.new/Bold.ttf", "Saved/Regular.ttf", "Ready/.ready/Regular.ttf"] {
      let path = fonts.join(file);
      fs::create_dir_all(path.parent().unwrap()).unwrap();
      fs::write(path, b"font").unwrap();
    }
    drop_unfinished(&fonts);
    let left = ["New", "Saved/.new", "Saved/Regular.ttf", "Ready/.ready/Regular.ttf"].map(|f| fonts.join(f).exists());
    fs::remove_dir_all(&fonts).unwrap();
    assert_eq!(left, [false, false, true, true]);
  }

  #[test]
  fn keeping_a_downloaded_file_again_keeps_its_cover_and_source() {
    let mut index = HashMap::new();
    index.insert("Dune.epub".to_string(), BookMeta { title: "Dune".into(), cover: Some("c".into()), source: Some("s".into()), ..BookMeta::default() });
    remember_book(&mut index, "Dune.epub", "Dune".into(), Some("Frank Herbert".into()), Some("dune-id".into()));
    let meta = &index["Dune.epub"];
    assert_eq!((meta.cover.as_deref(), meta.source.as_deref(), meta.author.as_deref()), (Some("c"), Some("s"), Some("Frank Herbert")));
    assert_eq!(meta.document.as_deref(), Some("dune-id"));
  }

  #[test]
  fn keeps_acsm_downloads_recognizable() {
    let mime = Some("application/vnd.adobe.adept+xml; charset=utf-8");
    let meta = BookMeta { title: "Book".into(), ..BookMeta::default() };
    assert_eq!(download_name("/fulfill", mime, None, None, &meta), "Book.acsm");
    assert_eq!(download_name("/fulfill.php", None, mime, Some("attachment; filename=book"), &meta), "book.acsm");
    assert_eq!(download_name("/file.acsm", None, None, Some("attachment; filename=Book.ACSM"), &meta), "Book.ACSM");
  }

  #[test]
  fn resolves_extensions_and_names() {
    assert_eq!(ext_from_href("https://x.org/b/1342.epub?x=1").as_deref(), Some("epub"));
    // Gutenberg-style suffixes aren't extensions; the MIME type decides.
    assert_eq!(ext_from_href("https://m.gutenberg.org/ebooks/1342.epub3.images"), None);
    assert_eq!(ext_from_mime("application/epub+zip; charset=x"), Some("epub"));
    assert!(safe_name("../../etc/passwd").is_err()); // path tricks never escape the folder
    assert_eq!(safe_name("a/../b.epub").unwrap(), "a..b.epub");
    assert!(safe_name(".crosspoint-sync.json").is_err());
    assert_eq!(urlencoding_decode(&urlencoding_encode("/Books/Été 1.epub")).unwrap(), "/Books/Été 1.epub");
    assert_eq!(disposition_filename(r#"attachment; filename="Dune - Frank Herbert.epub""#).as_deref(), Some("Dune - Frank Herbert.epub"));
    assert_eq!(disposition_filename("attachment; filename=\"x.epub\"; filename*=UTF-8''%C3%89t%C3%A9.epub").as_deref(), Some("Été.epub"));
    assert_eq!(disposition_filename("inline"), None);
  }
}



// Fonts saved on this device for sending later: <app data>/Fonts/<family>/<file>.
fn fonts_dir(app: &AppHandle, family: Option<&str>) -> Res<PathBuf> {
  let mut dir = app.path().app_data_dir().map_err(err)?.join("Fonts");
  if let Some(f) = family {
    dir = dir.join(safe_name(f)?);
  }
  fs::create_dir_all(&dir).map_err(err)?;
  Ok(dir)
}

#[derive(Serialize)]
pub struct SavedFont {
  family: String,
  files: Vec<String>,
}

#[tauri::command]
pub fn list_saved_fonts(app: AppHandle) -> Res<Vec<SavedFont>> {
  let mut out = Vec::new();
  for entry in fs::read_dir(fonts_dir(&app, None)?).map_err(err)?.flatten() {
    if !entry.path().is_dir() {
      continue;
    }
    let _ = finish_font(&entry.path());
    let mut files: Vec<String> = fs::read_dir(entry.path())
      .map_err(err)?
      .flatten()
      .filter_map(|f| f.file_name().into_string().ok())
      .filter(|n| !n.starts_with('.'))
      .collect();
    files.sort();
    if let (Ok(family), false) = (entry.file_name().into_string(), files.is_empty()) {
      out.push(SavedFont { family, files });
    }
  }
  out.sort_by(|a, b| a.family.to_lowercase().cmp(&b.family.to_lowercase()));
  Ok(out)
}

// Returns the name it is saved under.
#[tauri::command]
pub async fn save_font_file(app: AppHandle, request: Request<'_>) -> Res<String> {
  let header = |k: &str| request.headers().get(k).and_then(|v| v.to_str().ok()).and_then(urlencoding_decode).ok_or("missing header");
  let dir = fonts_dir(&app, Some(&header("x-family")?))?;
  let name = safe_name(&header("x-name")?)?;
  // "2/4": the second of the four files saved together.
  let file = header("x-file")?;
  let (number, count) = file.split_once('/').ok_or("invalid header")?;
  stage_font(&dir, &name, &body_bytes(&request)?, number == "1", number == count).map_err(err)?;
  Ok(name)
}

/// Keeps the files of a family aside in `.new` until the last one is there, so one that doesn't fit leaves all older ones as they were.
/// Then they are `.ready`, which is finished later if the app is closed meanwhile. Fonts are saved one family at a time (saved.js).
fn stage_font(dir: &Path, name: &str, bytes: &[u8], first: bool, last: bool) -> std::io::Result<()> {
  let new = dir.join(".new");
  if first {
    finish_font(dir)?;
    let _ = fs::remove_dir_all(&new); // from a save that was cut short
  }
  let stage = || {
    fs::create_dir_all(&new)?;
    fs::write(new.join(name), bytes)?;
    if last { fs::rename(&new, dir.join(".ready")) } else { Ok(()) }
  };
  stage().inspect_err(|_| {
    let _ = fs::remove_dir_all(&new);
  })?;
  if last { finish_font(dir) } else { Ok(()) }
}

/// Removes what a save left behind when the app was closed in the middle of it. Only for startup, when nothing is being saved.
pub fn drop_unfinished_fonts(app: &AppHandle) {
  if let Ok(dir) = fonts_dir(app, None) {
    drop_unfinished(&dir);
  }
}

fn drop_unfinished(fonts: &Path) {
  for family in fs::read_dir(fonts).into_iter().flatten().flatten() {
    let _ = fs::remove_dir_all(family.path().join(".new"));
    let _ = fs::remove_dir(family.path()); // fails, as it should, when there are files in it
  }
}

/// Puts the files that are ready in place of the older ones.
fn finish_font(dir: &Path) -> std::io::Result<()> {
  let ready = dir.join(".ready");
  // Two calls at once can each move some of them.
  let gone = |e: std::io::Error| if e.kind() == std::io::ErrorKind::NotFound { Ok(()) } else { Err(e) };
  let files = match fs::read_dir(&ready) {
    Ok(files) => files.collect::<Result<Vec<_>, _>>()?,
    Err(e) => return gone(e),
  };
  for file in files {
    fs::rename(file.path(), dir.join(file.file_name())).or_else(gone)?;
  }
  fs::remove_dir(&ready).or_else(gone)
}

// Where an Android phone keeps its own fonts. Other systems have none of these folders.
const SYSTEM_FONTS: [&str; 5] = ["/system/fonts", "/product/fonts", "/system_ext/fonts", "/vendor/fonts", "/odm/fonts"];

/// The files of the phone's own fonts that have letters to read a book in.
#[tauri::command]
pub async fn list_system_fonts() -> Vec<String> {
  let mut names: Vec<String> = SYSTEM_FONTS.iter()
    .flat_map(|dir| fs::read_dir(dir).into_iter().flatten().flatten())
    // Not the links from an older name to another font.
    .filter(|file| file.file_type().is_ok_and(|t| t.is_file()))
    .filter_map(|file| Some((file.file_name().into_string().ok()?, file.path())))
    // Noto Serif and Noto Sans are in the app, and the other 190 are for one script each, which Android uses by itself.
    .filter(|(name, _)| !name.starts_with("Noto"))
    .filter(|(name, path)| [".ttf", ".otf"].iter().any(|end| name.to_lowercase().ends_with(end)) && fs::read(path).is_ok_and(|font| has_letters(&font) == Some(true)))
    .map(|(name, _)| name)
    .collect();
  names.sort();
  names.dedup();
  names
}

#[tauri::command]
pub async fn read_system_font(name: String) -> Res<tauri::ipc::Response> {
  let name = safe_name(&name)?;
  let path = SYSTEM_FONTS.iter().map(|dir| Path::new(dir).join(&name)).find(|path| path.is_file()).ok_or("This font is not on this phone.")?;
  fs::read(path).map(tauri::ipc::Response::new).map_err(err)
}

/// Whether a font has the Latin alphabet, as its table of characters ("cmap") tells. None: it is not laid out as a font.
fn has_letters(font: &[u8]) -> Option<bool> {
  let short = |at: usize| Some(u16::from_be_bytes(font.get(at..at + 2)?.try_into().ok()?) as usize);
  let long = |at: usize| Some(u32::from_be_bytes(font.get(at..at + 4)?.try_into().ok()?) as usize);
  let table = (0..short(4)?).map(|i| 12 + i * 16).find(|&at| font.get(at..at + 4) == Some(b"cmap".as_slice()))?;
  let cmap = long(table + 8)?;
  for i in 0..short(cmap + 2)? {
    let map = cmap + long(cmap + 8 + i * 8)?;
    // Each has ranges of characters. One in a range can still be without a glyph, which is glyph 0.
    let format = short(map)?;
    let glyph = |c: usize| match format {
      4 => {
        let size = short(map + 6)?;
        let last = (map + 14..map + 14 + size).step_by(2).find(|&at| short(at).is_some_and(|last| last >= c))?;
        let first = last + 2 + size;
        let (delta, list) = (short(first + size)?, first + 2 * size);
        let index = c.checked_sub(short(first)?)?;
        match short(list)? {
          0 => Some((c + delta) % 0x10000),
          offset => short(list + offset + index * 2),
        }
      }
      12 => (0..long(map + 12)?).map_while(|i| Some((long(map + 16 + i * 12)?, long(map + 20 + i * 12)?, long(map + 24 + i * 12)?)))
        .find(|(first, last, _)| (first..=last).contains(&&c))
        .map(|(first, _, glyph)| glyph + c - first),
      _ => None,
    };
    if ('A'..='Z').chain('a'..='z').all(|c| glyph(c as usize).is_some_and(|glyph| glyph != 0)) {
      return Some(true);
    }
  }
  Some(false)
}

#[tauri::command]
pub async fn read_font_file(app: AppHandle, family: String, name: String) -> Res<tauri::ipc::Response> {
  let bytes = fs::read(fonts_dir(&app, Some(&family))?.join(safe_name(&name)?)).map_err(err)?;
  Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub fn delete_saved_font(app: AppHandle, family: String, name: Option<String>) -> Res<()> {
  let dir = fonts_dir(&app, Some(&family))?;
  match name {
    Some(name) => fs::remove_file(dir.join(safe_name(&name)?)).map_err(err),
    None => fs::remove_dir_all(dir).map_err(err),
  }
}
