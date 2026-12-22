fn main() {
  // Xcode supplies these Swift symbols when linking the final iOS app.
  // Cargo's intermediate cdylib does not link the Swift sources.
  if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("ios") {
    for symbol in ["crosspoint_reload_widgets", "crosspoint_open_microblog", "crosspoint_save_image_to_photos", "crosspoint_reader", "crosspoint_reader_is_duo"] {
      println!("cargo:rustc-cdylib-link-arg=-Wl,-U,_{symbol}");
    }
  }
  tauri_build::build()
}
