package com.crosspointreader.sync

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import java.io.File

/** Same atomic directory format as Rust import_store and iOS ImportStore. */
internal object IncomingFiles {
  @Suppress("DEPRECATION")
  fun uris(intent: Intent): List<Uri> {
    val streams: List<Uri> = when (intent.action) {
      Intent.ACTION_VIEW -> listOfNotNull(intent.data)
      Intent.ACTION_SEND -> listOfNotNull(if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java) else intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM))
      Intent.ACTION_SEND_MULTIPLE -> (if (Build.VERSION.SDK_INT >= 33) intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java) else intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM)) ?: emptyList()
      else -> return emptyList()
    }
    val clips = intent.clipData?.let { clip -> (0 until clip.itemCount).mapNotNull { clip.getItemAt(it).uri } } ?: emptyList()
    return (streams + clips).filter { it.scheme == "content" || it.scheme == "file" }.distinct()
  }

  /** A web link shared as text (how browsers share a page), for CrossPaper. */
  fun link(intent: Intent): String? =
    if (intent.action == Intent.ACTION_SEND) intent.getStringExtra(Intent.EXTRA_TEXT)?.let { Regex("https?://\\S+").find(it)?.value } else null

  /** Queue a shared link as a one-line link.url file, in the same atomic format as copy(). */
  fun saveLink(context: Context, url: String, id: String) {
    require(id.matches(Regex("[a-zA-Z0-9-]+")))
    val delivered = context.getSharedPreferences("import-deliveries", Context.MODE_PRIVATE)
    if (delivered.getBoolean(id, false)) return
    val root = File(context.applicationInfo.dataDir, "ImportQueue").apply { check(mkdirs() || isDirectory) }
    val destination = File(root, id)
    if (!destination.isDirectory) {
      val staging = File(root, ".$id")
      staging.deleteRecursively()
      check(staging.mkdir()) { context.getString(R.string.import_folder) }
      File(staging, "link.url").writeText(url)
      check(staging.renameTo(destination)) { context.getString(R.string.import_save_link) }
    }
    check(delivered.edit().putBoolean(id, true).commit()) { context.getString(R.string.import_record_link) }
  }

  fun copy(context: Context, uri: Uri, id: String) {
    require(id.matches(Regex("[a-zA-Z0-9-]+")))
    // Persist completion separately from the queue: rotating or restoring the
    // activity must not resurrect a file the user already sent or removed.
    val delivered = context.getSharedPreferences("import-deliveries", Context.MODE_PRIVATE)
    if (delivered.getBoolean(id, false)) return
    val root = File(context.applicationInfo.dataDir, "ImportQueue").apply { check(mkdirs() || isDirectory) }
    val destination = File(root, id)
    // A prior process may have died after publish but before recording delivery.
    if (destination.isDirectory) {
      check(delivered.edit().putBoolean(id, true).commit()) { context.getString(R.string.import_record_file) }
      return
    }
    val resolver = context.contentResolver
    val displayName = if (uri.scheme == "content") {
      resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
        val column = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
        if (column >= 0 && cursor.moveToFirst()) cursor.getString(column) else null
      }
    } else null
    val name = displayName ?: uri.lastPathSegment ?: throw IllegalArgumentException(context.getString(R.string.import_no_name))
    require(validName(name)) { context.getString(R.string.import_unsupported, name) }
    // Tauri PathPlugin.getDataDir resolves applicationInfo.dataDir, not filesDir.
    val staging = File(root, ".$id")
    staging.deleteRecursively() // Retry an incomplete copy after process death.
    check(staging.mkdir()) { context.getString(R.string.import_folder) }
    try {
      resolver.openInputStream(uri)?.use { input ->
        File(staging, name).outputStream().use { output -> input.copyTo(output) }
      } ?: throw IllegalArgumentException(context.getString(R.string.import_read, name))
      check(staging.renameTo(destination)) { context.getString(R.string.import_save, name) }
      check(delivered.edit().putBoolean(id, true).commit()) { context.getString(R.string.import_record_file) }
    } catch (error: Exception) {
      staging.deleteRecursively()
      throw error
    }
  }

  private fun validName(name: String): Boolean =
    name.isNotEmpty() && !name.startsWith('.') && name.none { it == '/' || it == '\\' || it.isISOControl() } &&
      name.substringAfterLast('.', "").lowercase() in setOf("epub", "acsm", "md", "txt", "ttf", "otf", "cpfont", "png", "jpg", "jpeg", "webp", "gif", "bmp", "url")
}
