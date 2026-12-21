package com.crosspointreader.sync

import android.app.UiModeManager
import android.content.ClipData
import android.content.ContentValues
import android.content.Intent
import android.content.res.Configuration
import android.os.Build
import android.net.wifi.WifiManager
import android.os.Bundle
import android.os.SystemClock
import android.provider.MediaStore
import android.util.Base64
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.ViewTreeObserver
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout
import java.io.File

class MainActivity : TauriActivity() {
  companion object {
    private val importExecutor = java.util.concurrent.Executors.newSingleThreadExecutor()
    private const val DELIVERY_STATE = "crosspoint-import-delivery"
    private const val PAPER = 0xFFFAF8F3.toInt()
    private const val PAPER_DARK = 0xFF121110.toInt()
  }

  // Android drops incoming multicast unless the app holds a MulticastLock;
  // without it the Rust mDNS fallback never hears crosspoint.local answer.
  private var multicastLock: WifiManager.MulticastLock? = null

  // Android removes the system splash (icon on the page colour) as soon as this
  // window first draws, but the WebView paints the app much later, so the icon
  // only flashed. Hold drawing until the web app calls CrossPointTheme.ready(),
  // capped so a stuck page can never hide behind the splash.
  @Volatile private var webReady = false

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    importDelivery = savedInstanceState?.getString(DELIVERY_STATE) ?: java.util.UUID.randomUUID().toString()
    receiveFiles(intent, importDelivery)
    val content = findViewById<View>(android.R.id.content)
    val deadline = SystemClock.uptimeMillis() + 3000
    content.viewTreeObserver.addOnPreDrawListener(object : ViewTreeObserver.OnPreDrawListener {
      override fun onPreDraw(): Boolean {
        if (!webReady && SystemClock.uptimeMillis() < deadline) {
          content.postDelayed({ content.invalidate() }, 50)
          return false
        }
        content.viewTreeObserver.removeOnPreDrawListener(this)
        return true
      }
    })
    val wifi = applicationContext.getSystemService(WIFI_SERVICE) as WifiManager
    multicastLock = wifi.createMulticastLock("crosspoint-mdns").apply {
      setReferenceCounted(false)
      acquire()
    }
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    importDelivery = java.util.UUID.randomUUID().toString()
    receiveFiles(intent, importDelivery)
  }

  private var importDelivery = java.util.UUID.randomUUID().toString()

  override fun onSaveInstanceState(outState: Bundle) {
    outState.putString(DELIVERY_STATE, importDelivery)
    super.onSaveInstanceState(outState)
  }

  private fun receiveFiles(incoming: Intent?, delivery: String) {
    if (incoming == null) return
    val uris = IncomingFiles.uris(incoming)
    // A page shared from a browser arrives as text, with no file attached.
    val link = if (uris.isEmpty()) IncomingFiles.link(incoming) else null
    if (uris.isEmpty() && link == null) return
    // Resolve and copy content:// streams while the activity holds the sender's
    // temporary URI grant. No external-storage permission or network fetch.
    importExecutor.execute {
      val failures = mutableListOf<String>()
      if (link != null) {
        try { IncomingFiles.saveLink(applicationContext, link, "$delivery-link") }
        catch (error: Exception) { failures.add(error.message ?: "Couldn't save link") }
      }
      for ((index, uri) in uris.withIndex()) {
        try { IncomingFiles.copy(applicationContext, uri, "$delivery-$index") }
        catch (error: Exception) { failures.add(error.message ?: "Couldn't import file") }
      }
      runOnUiThread {
        webView?.evaluateJavascript("dispatchEvent(new Event('crosspoint-imports-changed'))", null)
        if (failures.isNotEmpty()) android.widget.Toast.makeText(this, failures.joinToString("\n"), android.widget.Toast.LENGTH_LONG).show()
      }
    }
  }

  override fun onDestroy() {
    multicastLock?.release()
    multicastLock = null
    super.onDestroy()
  }

  // Native pull-to-refresh: wry hands its WebView to setContentView (after
  // onWebViewCreate), so wrap it here. A pull fires `crosspoint-refresh` in the page;
  // the page calls CrossPointRefresh.done() once its data is back, and turns pulling
  // off while a sheet is open (its own scroll would otherwise read as a pull).
  private var refresher: SwipeRefreshLayout? = null
  @Volatile private var refreshEnabled = true

  override fun setContentView(view: View?) {
    if (view !is WebView) return super.setContentView(view)
    val swipe = SwipeRefreshLayout(this).apply {
      // MATCH_PARENT, not addView's WRAP_CONTENT default: a wrap-content WebView reports
      // a zero viewport height, so every vh/dvh unit in the page becomes 0 (sheets'
      // max-h-[92dvh] collapsed to nothing).
      addView(view, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
      setColorSchemeColors(0xFF4A7A62.toInt())
      setOnChildScrollUpCallback { _, _ -> !refreshEnabled || view.canScrollVertically(-1) }
      setOnRefreshListener { view.evaluateJavascript("dispatchEvent(new Event('crosspoint-refresh'))", null) }
    }
    refresher = swipe
    super.setContentView(swipe)
  }

  inner class RefreshBridge {
    @JavascriptInterface
    fun done() {
      runOnUiThread { refresher?.isRefreshing = false }
    }

    @JavascriptInterface
    fun setEnabled(enabled: Boolean) {
      refreshEnabled = enabled
    }
  }

  private var readerKeys = false
  @Volatile private var readerOpen = false

  // Edge-to-edge WebViews can report a zero CSS safe area over the gesture bar.
  private fun readerInsets(view: View) {
    val bars = ViewCompat.getRootWindowInsets(view)?.getInsets(WindowInsetsCompat.Type.navigationBars()) ?: return
    val location = IntArray(2)
    view.getLocationInWindow(location)
    val overlap = (location[1] + view.height - view.rootView.height + bars.bottom).coerceIn(0, bars.bottom)
    webView?.evaluateJavascript("document.documentElement.style.setProperty('--reader-bottom', ($overlap / devicePixelRatio) + 'px')", null)
  }

  inner class ReaderBridge {
    @JavascriptInterface
    fun configure(open: Boolean, awake: Boolean, keys: Boolean, orientation: Int) {
      runOnUiThread {
        readerOpen = open
        if (open) webView?.let { readerInsets(it) }
        readerKeys = open && keys
        webView?.keepScreenOn = open && awake
        requestedOrientation = if (open && orientation in 1..4) intArrayOf(-1, 1, 0, 9, 8)[orientation] else -1
      }
    }

    @JavascriptInterface
    fun battery(): Int = (getSystemService(BATTERY_SERVICE) as android.os.BatteryManager)
      .getIntProperty(android.os.BatteryManager.BATTERY_PROPERTY_CAPACITY)

    @JavascriptInterface
    fun appendClipping(text: String): Boolean {
      if (!readerOpen || text.length > 8192 || Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return false
      val folder = "Download/CrossPoint Sync/"
      val name = "My Clippings.txt"
      val collection = MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
      return try {
        val id = contentResolver.query(collection, arrayOf("_id"),
          "relative_path=? AND _display_name=? AND owner_package_name=?", arrayOf(folder, name, packageName), null)
          ?.use { if (it.moveToFirst()) it.getLong(0) else null }
        val uri = if (id != null) android.content.ContentUris.withAppendedId(collection, id)
          else contentResolver.insert(collection, ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, name)
            put(MediaStore.MediaColumns.MIME_TYPE, "text/plain")
            put(MediaStore.MediaColumns.RELATIVE_PATH, folder)
          }) ?: return false
        contentResolver.openOutputStream(uri, "wa")?.use { it.write(text.toByteArray()) } != null
      } catch (_: Exception) { false }
    }

    @JavascriptInterface
    fun lookup(word: String): Boolean {
      if (!readerOpen || word.length > 200) return false
      val intent = Intent(Intent.ACTION_PROCESS_TEXT).setType("text/plain")
        .putExtra(Intent.EXTRA_PROCESS_TEXT, word).putExtra(Intent.EXTRA_PROCESS_TEXT_READONLY, true)
      return try { startActivity(intent); true } catch (_: android.content.ActivityNotFoundException) { false }
    }
  }

  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    val key = when (event.keyCode) {
      KeyEvent.KEYCODE_VOLUME_UP -> if (readerKeys) "up" else null
      KeyEvent.KEYCODE_VOLUME_DOWN -> if (readerKeys) "down" else null
      KeyEvent.KEYCODE_BACK -> if (readerOpen) "back" else null
      else -> null
    }
    if (key == null) return super.dispatchKeyEvent(event)
    if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) {
      webView?.evaluateJavascript("dispatchEvent(new CustomEvent('reader-key',{detail:'$key'}))", null)
    }
    return true
  }

  // Android's WebView has no Web Share API, so the app shares clipping cards
  // through this bridge: window.CrossPointShare.share(text, pngBase64, title).
  override fun onWebViewCreate(webView: WebView) {
    this.webView = webView
    // Paint the page colour until the web app draws, instead of WebView's default black.
    val night = resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
    webView.setBackgroundColor(if (night) PAPER_DARK else PAPER)
    // WebView's textZoom grows text but not the boxes around it, so large system
    // fonts overflowed fixed-height buttons. The page scales its root font size
    // by CrossPointTheme.fontScale() instead, which grows every rem together.
    webView.settings.textZoom = 100
    webView.addOnLayoutChangeListener { view, _, _, _, _, _, _, _, _ ->
      if (readerOpen) readerInsets(view)
    }
    webView.addJavascriptInterface(ReaderBridge(), "CrossPointReader")
    webView.addJavascriptInterface(ShareBridge(), "CrossPointShare")
    webView.addJavascriptInterface(WidgetBridge(), "CrossPointWidget")
    webView.addJavascriptInterface(ThemeBridge(), "CrossPointTheme")
    webView.addJavascriptInterface(FilesBridge(), "CrossPointFiles")
    webView.addJavascriptInterface(RefreshBridge(), "CrossPointRefresh")
  }

  // Saves through MediaStore so images land in the gallery (Pictures/CrossPoint Sync)
  // and other files in Download/CrossPoint Sync. window.CrossPointFiles.save(base64,
  // name, mime) returns the saved path, "unsupported" before Android 10 (the app falls
  // back to its own save), or "error:<reason>".
  inner class FilesBridge {
    @JavascriptInterface
    fun save(base64: String, name: String, mime: String): String {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return "unsupported"
      return try {
        val image = mime.startsWith("image/")
        val folder = if (image) "Pictures/CrossPoint Sync" else "Download/CrossPoint Sync"
        val collection =
          if (image) MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
          else MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
        val values = ContentValues().apply {
          put(MediaStore.MediaColumns.DISPLAY_NAME, name)
          put(MediaStore.MediaColumns.MIME_TYPE, mime)
          put(MediaStore.MediaColumns.RELATIVE_PATH, folder)
          put(MediaStore.MediaColumns.IS_PENDING, 1)
        }
        val uri = contentResolver.insert(collection, values) ?: return "error:couldn't create the file"
        contentResolver.openOutputStream(uri)?.use { it.write(Base64.decode(base64, Base64.DEFAULT)) }
          ?: return "error:couldn't write the file"
        contentResolver.update(uri, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
        "$folder/$name"
      } catch (e: Exception) {
        "error:${e.message ?: "save failed"}"
      }
    }
  }

  private var webView: WebView? = null
  private var appliedPref: String? = null

  // In-app Appearance: window.CrossPointTheme.apply("system"|"light"|"dark", isDark).
  // The per-app night mode also picks the values-night splash on the next launch.
  inner class ThemeBridge {
    @JavascriptInterface
    fun fontScale(): Float = resources.configuration.fontScale

    @JavascriptInterface
    fun ready() {
      webReady = true
    }

    @JavascriptInterface
    fun apply(pref: String, dark: Boolean) {
      runOnUiThread {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && pref != appliedPref) {
          getSystemService(UiModeManager::class.java).setApplicationNightMode(
            when (pref) {
              "dark" -> UiModeManager.MODE_NIGHT_YES
              "light" -> UiModeManager.MODE_NIGHT_NO
              else -> UiModeManager.MODE_NIGHT_AUTO
            }
          )
          appliedPref = pref
        }
        val color = if (dark) PAPER_DARK else PAPER
        @Suppress("DEPRECATION")
        window.statusBarColor = color
        @Suppress("DEPRECATION")
        window.navigationBarColor = color
        WindowInsetsControllerCompat(window, window.decorView).apply {
          isAppearanceLightStatusBars = !dark
          isAppearanceLightNavigationBars = !dark
        }
        webView?.setBackgroundColor(color)
      }
    }
  }

  // Home screen widget data: window.CrossPointWidget.update(json, coverPngBase64 or "", imagesOnly).
  inner class WidgetBridge {
    @JavascriptInterface
    fun update(json: String, coverBase64: String, imagesOnly: Boolean) {
      ReadingWidget.saveFromApp(this@MainActivity, json, coverBase64, imagesOnly)
    }
  }

  inner class ShareBridge {
    @JavascriptInterface
    fun shareText(text: String, title: String) {
      val send = Intent(Intent.ACTION_SEND).apply {
        type = "text/plain"
        putExtra(Intent.EXTRA_TEXT, text)
      }
      runOnUiThread { startActivity(Intent.createChooser(send, title)) }
    }

    @JavascriptInterface
    fun share(text: String, pngBase64: String, title: String) {
      val dir = File(cacheDir, "share").apply { mkdirs() }
      val file = File(dir, "clipping.png")
      file.writeBytes(Base64.decode(pngBase64, Base64.DEFAULT))
      val uri = FileProvider.getUriForFile(this@MainActivity, "$packageName.fileprovider", file)
      val send = Intent(Intent.ACTION_SEND).apply {
        type = "image/png"
        putExtra(Intent.EXTRA_STREAM, uri)
        if (text.isNotEmpty()) putExtra(Intent.EXTRA_TEXT, text)
        clipData = ClipData.newRawUri(title, uri)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
      runOnUiThread { startActivity(Intent.createChooser(send, title)) }
    }
  }
}
