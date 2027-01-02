package com.crosspointreader.sync

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.util.Base64
import android.util.TypedValue
import android.view.View
import android.widget.RemoteViews
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.text.NumberFormat
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.max
import kotlin.math.roundToInt

open class ReadingWidget : AppWidgetProvider() {
  protected open val focus = "reading"
  override fun onAppWidgetOptionsChanged(context: Context, manager: AppWidgetManager, id: Int, options: Bundle) {
    manager.updateAppWidget(id, render(context, manager, id, focus))
  }
  override fun onReceive(context: Context, intent: Intent) {
    super.onReceive(context, intent)
    if (intent.action == Intent.ACTION_DATE_CHANGED || intent.action == Intent.ACTION_TIMEZONE_CHANGED || intent.action == Intent.ACTION_TIME_CHANGED) refresh(context)
  }
  override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
    ids.forEach { manager.updateAppWidget(it, render(context, manager, it, focus)) }
    if (!fetching.compareAndSet(false, true)) return
    val pending = goAsync()
    Thread {
      try {
        if (fetch(context)) {
          refresh(context)
          if (fetchImages(context)) refresh(context)
        }
      }
      catch (_: Exception) { /* Transient failures retain the last snapshot. */ }
      finally { fetching.set(false); pending.finish() }
    }.start()
  }

  companion object {
    const val PREFS = "reading_widget"
    const val COVER = "widget_cover.png"
    private val lock = Any()
    private val fetching = AtomicBoolean(false)
    private class Unauthorized : Exception()
    private fun day(calendar: Calendar = Calendar.getInstance()): String = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(calendar.time)
    private fun year(): Int = Calendar.getInstance().get(Calendar.YEAR)
    private fun currentStreak(data: JSONObject): Int {
      if (data.optString("snapshot_day") == day()) return data.optInt("current_streak")
      val dates = data.optJSONArray("history_days") ?: return if (data.optString("snapshot_day") == day()) data.optInt("current_streak") else 0
      if (dates.length() == 0) return if (data.optString("snapshot_day") == day()) data.optInt("current_streak") else 0
      val known = (0 until dates.length()).map { dates.optString(it) }.toSet()
      val cursor = Calendar.getInstance()
      val yesterday = Calendar.getInstance().apply { add(Calendar.DATE, -1) }
      if (data.optString("snapshot_day") == day(yesterday) && known.contains(day(yesterday))) return data.optInt("current_streak")
      if (!known.contains(day(cursor))) cursor.add(Calendar.DATE, -1)
      var count = 0
      while (known.contains(day(cursor))) { count++; cursor.add(Calendar.DATE, -1) }
      return count
    }
    private fun get(session: JSONObject, path: String): JSONObject? {
      val conn = URL(session.getString("server") + path).openConnection() as HttpURLConnection
      conn.connectTimeout = 10_000
      conn.readTimeout = 10_000
      conn.setRequestProperty("x-auth-user", session.getString("username"))
      conn.setRequestProperty("x-auth-key", session.getString("key"))
      conn.setRequestProperty("accept", "application/json")
      return try {
        if (conn.responseCode == 401) throw Unauthorized()
        if (conn.responseCode == 200) JSONObject(conn.inputStream.bufferedReader().use { it.readText() }) else null
      } finally { conn.disconnect() }
    }
    fun saveFromApp(context: Context, json: String, coverBase64: String, imagesOnly: Boolean) {
      synchronized(lock) {
        val file = File(context.filesDir, COVER)
        val incoming = JSONObject(json)
        val previous = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString("data", null)?.let { JSONObject(it) }
        val session = incoming.optJSONObject("session")
        val oldSession = previous?.optJSONObject("session")
        val sameCover = previous != null && session != null && oldSession != null &&
          listOf("server", "username").all { !session.isNull(it) && session.optString(it) == oldSession.optString(it) } &&
          listOf("book_document", "cover_url").all { !incoming.isNull(it) && incoming.optString(it) == previous.optString(it) }
        val sameAccount = session != null && oldSession != null &&
          listOf("server", "username").all { !session.isNull(it) && session.optString(it) == oldSession.optString(it) }
        if (imagesOnly) {
          if (!sameAccount || previous == null) return
          var changed = false
          val covers = incoming.optJSONArray("goal_covers") ?: JSONArray()
          val saved = previous.optJSONArray("goal_covers") ?: JSONArray()
          for (n in 0 until saved.length()) {
            val old = saved.getJSONObject(n)
            val image = (0 until covers.length()).map { covers.getJSONObject(it) }.firstOrNull {
              it.optString("document") == old.optString("document") &&
                it.optString("cover_url") == old.optString("cover_url") && it.optString("image").isNotEmpty()
            }
            if (image != null && image.optString("image") != old.optString("image")) {
              old.put("image", image.optString("image"))
              changed = true
            }
          }
          if (sameCover && coverBase64.isNotEmpty()) {
            file.writeBytes(Base64.decode(coverBase64, Base64.DEFAULT))
            changed = true
          }
          if (changed) context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString("data", previous.toString()).apply()
          if (!changed) return
        } else {
          if (sameAccount) {
            val covers = incoming.optJSONArray("goal_covers")
            val saved = previous?.optJSONArray("goal_covers")
            if (covers != null && saved != null) for (n in 0 until covers.length()) {
              val image = covers.getJSONObject(n)
              if (image.optString("image").isNotEmpty()) continue
              val old = (0 until saved.length()).map { saved.getJSONObject(it) }.firstOrNull {
                it.optString("document") == image.optString("document") && it.optString("cover_url") == image.optString("cover_url")
              }
              if (old != null && old.optString("image").isNotEmpty()) image.put("image", old.optString("image"))
            }
          }
          if (coverBase64.isNotEmpty()) file.writeBytes(Base64.decode(coverBase64, Base64.DEFAULT))
          else if (!sameCover) file.delete()
          context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString("data", incoming.toString()).apply()
        }
      }
      refresh(context)
    }
    private fun allBooks(session: JSONObject): JSONArray? {
      val items = JSONArray()
      val seen = mutableSetOf<String>()
      var path = "/api/v1/progress?limit=500&include_history=1"
      while (true) {
        val page = get(session, path) ?: return null
        val batch = page.optJSONArray("items") ?: return null
        for (n in 0 until batch.length()) items.put(batch.getJSONObject(n))
        val next = page.takeUnless { it.isNull("next") }?.optString("next")?.takeIf { it.isNotEmpty() } ?: return items
        if (!seen.add(next)) return null
        path = "/api/v1/progress?limit=500&include_history=1&cursor=" + URLEncoder.encode(next, "UTF-8")
      }
    }
    private fun fetch(context: Context): Boolean {
      val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
      val original = synchronized(lock) {
        val json = prefs.getString("data", null) ?: return false
        json to runCatching { File(context.filesDir, COVER).readBytes() }.getOrNull()
      }
      var data = JSONObject(original.first)
      val session = data.optJSONObject("session") ?: return false
      val hasCover = original.second != null
      var changedCover = false
      try {
        val tz = -TimeZone.getDefault().getOffset(System.currentTimeMillis()) / 60_000
        var loaded = 0
        get(session, "/api/v1/stats/overview?tz=$tz")?.let { o ->
          loaded++
          val seconds = o.optDouble("seconds", 0.0)
          data.put("stats", if (seconds >= 60) o.optInt("current_streak").let { context.resources.getQuantityString(R.plurals.widget_stats_time, it, it, (seconds / 3600).roundToInt()) }
            else context.getString(R.string.widget_stats_pages, NumberFormat.getIntegerInstance().format(o.optInt("pages_read")), o.optInt("finished_this_year")))
          val dates = JSONArray()
          val bytes = Base64.decode(o.optString("history_b64"), Base64.DEFAULT)
          val utc = Calendar.getInstance(TimeZone.getTimeZone("UTC")).apply { clear(); set(2000, 0, 1); add(Calendar.DATE, o.optInt("anchor_day")) }
          val fmt = SimpleDateFormat("yyyy-MM-dd", Locale.US).apply { timeZone = TimeZone.getTimeZone("UTC") }
          for (n in 0 until bytes.size * 8) {
            if ((bytes[n / 8].toInt() and (1 shl (n % 8))) != 0) dates.put(fmt.format(utc.time))
            utc.add(Calendar.DATE, -1)
          }
          data.put("history_days", dates).put("history_known", true).put("current_streak", o.optInt("current_streak"))
            .put("longest_streak", o.optInt("longest_streak")).put("finished_this_year", o.optInt("finished_this_year"))
            .put("snapshot_day", day())
        }
        get(session, "/api/v1/account/reading-goals?tz=$tz")?.let { g ->
          loaded++
          val priorCovers = data.optJSONArray("goal_covers") ?: JSONArray()
          val goals = g.optJSONArray("goals") ?: JSONArray()
          val goal = (0 until goals.length()).map { goals.getJSONObject(it) }.firstOrNull { it.optInt("year") == year() }
          data.put("goal", goal ?: JSONObject.NULL).put("goals", goals).put("goal_supported", true).put("recent_finished", g.optJSONArray("recent_finished") ?: JSONArray())
          data.put("recent_finished_year", g.optInt("year"))
          val recent = data.optJSONArray("recent_finished") ?: JSONArray()
          val ids = (0 until recent.length()).map { recent.getJSONObject(it).optString("document") }.toSet()
          data.put("goal_covers", JSONArray().also { retained ->
            if (goal != null && g.optInt("year") == year()) for (n in 0 until priorCovers.length()) {
              val cover = priorCovers.getJSONObject(n)
              if (ids.contains(cover.optString("document"))) retained.put(cover)
            }
          })
        }
        allBooks(session)?.let { items ->
          loaded++
          val current = (0 until items.length()).map { items.getJSONObject(it) }.firstOrNull { it.optString("status") == "reading" && title(it) != null }
          val oldDocument = data.optString("book_document")
          data.put("label", if (current == null) "CROSSPOINT SYNC" else context.getString(R.string.widget_continue))
            .put("title", current?.let { title(it) } ?: context.getString(R.string.widget_nothing))
            .put("author", current?.takeUnless { it.isNull("author") }?.optString("author") ?: "")
            .put("percent", current?.let { ((it.optDouble("percentage", 0.0).takeIf { value -> value.isFinite() } ?: 0.0).coerceIn(0.0, 1.0) * 100).roundToInt() } ?: -1)
            .put("book_document", current?.optString("document") ?: JSONObject.NULL)
          // The server looks up a new book's cover when asked for it.
          val link = current?.takeUnless { it.isNull("cover_url") }?.optString("cover_url")
            ?: current?.let { runCatching { get(session, "/api/v1/documents/${it.optString("document")}/cover") }.getOrNull() }
              ?.takeUnless { it.isNull("url") }?.optString("url")
          // A cover from the server's own library is a path on the server: resolve it like the app does.
          val url = link?.let { if (it.startsWith("/")) session.getString("server") + it else it }
          val old = data.takeUnless { it.isNull("cover_url") }?.optString("cover_url")
          changedCover = url != old || current?.optString("document") != oldDocument || !hasCover
          data.put("cover_url", url ?: JSONObject.NULL)
          val recent = if (data.optJSONObject("goal")?.optInt("year") == year() && data.optInt("recent_finished_year") == year())
            data.optJSONArray("recent_finished") ?: JSONArray() else JSONArray()
          val previous = data.optJSONArray("goal_covers") ?: JSONArray()
          val covers = JSONArray()
          for (n in 0 until recent.length()) {
            if (covers.length() >= 3) break
            val document = recent.getJSONObject(n).optString("document")
            val book = (0 until items.length()).map { items.getJSONObject(it) }.firstOrNull { it.optString("document") == document } ?: continue
            val link = book.takeUnless { it.isNull("cover_url") }?.optString("cover_url")?.takeIf { it.isNotEmpty() } ?: continue
            val resolved = if (link.startsWith("/")) session.getString("server") + link else link
            val saved = (0 until previous.length()).map { previous.getJSONObject(it) }
              .firstOrNull { it.optString("document") == document && it.optString("cover_url") == resolved && it.optString("image").isNotEmpty() }
            covers.put(JSONObject().put("document", document).put("cover_url", resolved).put("image", saved?.optString("image") ?: ""))
          }
          data.put("goal_covers", covers)
        }
        if (loaded == 0) return false
        if (loaded == 3) data.put("updated_at", SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US).apply { timeZone = TimeZone.getTimeZone("UTC") }.format(java.util.Date()))
      } catch (_: Unauthorized) {
        data = JSONObject().put("label", "CROSSPOINT SYNC").put("title", context.getString(R.string.widget_signed_out)).put("percent", -1)
        changedCover = true
      }
      synchronized(lock) {
        // Cover-only app publications also supersede this network refresh.
        val currentCover = runCatching { File(context.filesDir, COVER).readBytes() }.getOrNull()
        if (prefs.getString("data", null) != original.first || !java.util.Arrays.equals(currentCover, original.second)) return false
        if (changedCover) {
          val file = File(context.filesDir, COVER)
          file.delete()
        }
        prefs.edit().putString("data", data.toString()).apply()
      }
      return true
    }
    private fun fetchImages(context: Context): Boolean {
      val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
      val original = synchronized(lock) {
        val json = prefs.getString("data", null) ?: return false
        json to runCatching { File(context.filesDir, COVER).readBytes() }.getOrNull()
      }
      val data = JSONObject(original.first)
      if (data.optJSONObject("session") == null) return false
      val coverUrl = data.optString("cover_url").takeIf { it.isNotEmpty() && it != "null" }
      val cover = if (original.second == null && coverUrl != null) runCatching { coverPng(coverUrl) }.getOrNull() else null
      val covers = if (data.optJSONObject("goal")?.optInt("year") == year() && data.optInt("recent_finished_year") == year())
        data.optJSONArray("goal_covers") ?: JSONArray() else JSONArray()
      var changed = cover != null
      for (n in 0 until covers.length()) {
        val item = covers.getJSONObject(n)
        if (item.optString("image").isNotEmpty()) continue
        val url = item.optString("cover_url").takeIf { it.isNotEmpty() } ?: continue
        val image = runCatching { coverPng(url, 112, 168)?.let { Base64.encodeToString(it, Base64.NO_WRAP) } }.getOrNull()
        if (!image.isNullOrEmpty()) { item.put("image", image); changed = true }
      }
      if (!changed) return false
      synchronized(lock) {
        val current = prefs.getString("data", null)
        val currentCover = runCatching { File(context.filesDir, COVER).readBytes() }.getOrNull()
        if (current != original.first || !java.util.Arrays.equals(currentCover, original.second)) return false
        if (cover != null) File(context.filesDir, COVER).writeBytes(cover)
        prefs.edit().putString("data", data.toString()).apply()
      }
      return true
    }
    private fun title(book: JSONObject): String? = listOf("title", "filename").firstNotNullOfOrNull { k -> book.takeUnless { it.isNull(k) }?.optString(k)?.takeIf { it.isNotEmpty() } }
    private fun coverPng(link: String, width: Int = 168, height: Int = 252): ByteArray? {
      val conn = URL(link).openConnection() as HttpURLConnection
      conn.connectTimeout = 10_000
      conn.readTimeout = 10_000
      val src = try { if (conn.responseCode != 200) return null; BitmapFactory.decodeStream(conn.inputStream) } finally { conn.disconnect() } ?: return null
      val out = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
      val scale = max(width.toFloat() / src.width, height.toFloat() / src.height)
      val w = src.width * scale; val h = src.height * scale
      Canvas(out).drawBitmap(src, null, android.graphics.RectF((width - w) / 2, (height - h) / 2, (width + w) / 2, (height + h) / 2), null)
      return java.io.ByteArrayOutputStream().also { out.compress(Bitmap.CompressFormat.PNG, 100, it) }.toByteArray()
    }
    fun refresh(context: Context) {
      val manager = AppWidgetManager.getInstance(context)
      listOf(ReadingWidget::class.java to "reading", StreakWidget::class.java to "streak", GoalWidget::class.java to "goal").forEach { (type, focus) ->
        manager.getAppWidgetIds(ComponentName(context, type)).forEach { id -> manager.updateAppWidget(id, render(context, manager, id, focus)) }
      }
    }
    private fun render(context: Context, manager: AppWidgetManager, id: Int, focus: String): RemoteViews {
      // Android gives the landscape height as the minimum and the portrait height as the maximum.
      val options = manager.getAppWidgetOptions(id)
      val landscape = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, 110)
      val portrait = max(landscape, options.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, 110))
      return RemoteViews(render(context, manager, id, focus, landscape), render(context, manager, id, focus, portrait))
    }
    private fun render(context: Context, manager: AppWidgetManager, id: Int, focus: String, height: Int): RemoteViews {
      val views = RemoteViews(context.packageName, R.layout.reading_widget)
      val data = synchronized(lock) { context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString("data", null)?.let { runCatching { JSONObject(it) }.getOrNull() } }
      val options = manager.getAppWidgetOptions(id)
      val width = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 250)
      val compact = width < 220
      val expanded = height >= 300
      val short = height < 145
      // Rows of reading days that fit under the content.
      fun weeks(content: Int) = ((height - content) / 27).coerceIn(0, 5)
      val signedIn = data?.optJSONObject("session") != null
      var destination = "library"
      views.setViewVisibility(R.id.widget_cover, View.GONE)
      views.setViewVisibility(R.id.widget_progress, View.GONE)
      views.setViewVisibility(R.id.widget_progress_row, View.GONE)
      views.setViewVisibility(R.id.widget_author, View.GONE)
      views.setViewVisibility(R.id.widget_history, View.GONE)
      views.setViewVisibility(R.id.widget_detail, View.GONE)
      views.setViewVisibility(R.id.widget_goal_covers, View.GONE)
      views.removeAllViews(R.id.widget_goal_covers)
      views.setTextViewText(R.id.widget_author, "")
      views.setTextViewText(R.id.widget_percent, "")
      views.setTextViewTextSize(R.id.widget_title, TypedValue.COMPLEX_UNIT_SP, if (focus == "reading") (if (expanded) 18f else 16f) else (if (compact) 28f else 36f))
      views.setInt(R.id.widget_title, "setMaxLines", if (expanded) 3 else 2)
      if (!signedIn || data == null) {
        views.setTextViewText(R.id.widget_label, "CROSSPOINT SYNC")
        views.setTextViewText(R.id.widget_title, context.getString(R.string.widget_open_app))
        views.setTextViewTextSize(R.id.widget_title, TypedValue.COMPLEX_UNIT_SP, 16f)
        views.setTextViewText(R.id.widget_stats, "")
      } else if (focus == "reading") {
        views.setTextViewText(R.id.widget_label, data.optString("label"))
        views.setTextViewText(R.id.widget_title, data.optString("title"))
        if (!short) { views.setViewVisibility(R.id.widget_author, View.VISIBLE); views.setTextViewText(R.id.widget_author, data.optString("author")) }
        views.setTextViewText(R.id.widget_stats, data.optString("stats"))
        views.setViewVisibility(R.id.widget_stats, if (short) View.GONE else View.VISIBLE)
        val percent = data.optInt("percent", -1)
        if (percent >= 0) {
          views.setViewVisibility(R.id.widget_progress, View.VISIBLE)
          views.setViewVisibility(R.id.widget_progress_row, View.VISIBLE)
          views.setProgressBar(R.id.widget_progress, 100, percent.coerceIn(0, 100), false)
          views.setTextViewText(R.id.widget_percent, "$percent%")
        }
        val bitmap = if (!compact) BitmapFactory.decodeFile(File(context.filesDir, COVER).path) else null
        if (bitmap != null) views.setImageViewBitmap(R.id.widget_cover, bitmap) else views.setImageViewResource(R.id.widget_cover, R.drawable.widget_cover_empty)
        if (bitmap != null || (!compact && percent >= 0)) views.setViewVisibility(R.id.widget_cover, View.VISIBLE)
        if (!compact && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
          val cover = if (expanded) 120f else if (short) 84f else 96f // as tall as the text beside it needs
          views.setViewLayoutWidth(R.id.widget_cover, cover / 1.5f, TypedValue.COMPLEX_UNIT_DIP)
          views.setViewLayoutHeight(R.id.widget_cover, cover, TypedValue.COMPLEX_UNIT_DIP)
          views.setViewLayoutHeight(R.id.widget_text, cover, TypedValue.COMPLEX_UNIT_DIP) // the progress bar ends level with the cover
        }
        if (!data.isNull("book_document")) destination = "book/${data.optString("book_document")}"
        if (data.optBoolean("history_known")) history(context, views, data, weeks(if (expanded) 185 else 161))
      } else if (focus == "streak") {
        destination = "stats"
        views.setTextViewText(R.id.widget_label, context.getString(R.string.widget_streak))
        if (data.optBoolean("history_known")) {
          val streak = currentStreak(data)
          views.setTextViewText(R.id.widget_title, context.resources.getQuantityString(R.plurals.widget_days, streak, streak))
          views.setTextViewText(R.id.widget_stats, context.resources.getQuantityString(R.plurals.widget_longest, data.optInt("longest_streak"), data.optInt("longest_streak")))
          history(context, views, data, weeks(125).coerceAtLeast(1))
        } else {
          views.setTextViewText(R.id.widget_title, context.getString(R.string.widget_reading_days))
          views.setTextViewTextSize(R.id.widget_title, TypedValue.COMPLEX_UNIT_SP, 18f)
          views.setTextViewText(R.id.widget_stats, context.getString(R.string.widget_sync_history))
        }
      } else {
        val allGoals = data.optJSONArray("goals")
        val goal = if (allGoals != null) (0 until allGoals.length()).map { allGoals.getJSONObject(it) }.firstOrNull { it.optInt("year") == year() }
          else data.optJSONObject("goal")?.takeIf { it.optInt("year") == year() }
        destination = if (goal == null) "settings/goals" else "stats"
        views.setTextViewText(R.id.widget_label, if (goal == null) context.getString(R.string.widget_no_goal) else context.getString(R.string.widget_goal, year()))
        if (goal == null) {
          views.setTextViewText(R.id.widget_title, context.getString(R.string.widget_own_pace))
          views.setTextViewTextSize(R.id.widget_title, TypedValue.COMPLEX_UNIT_SP, 18f)
          views.setTextViewText(R.id.widget_stats, context.getString(R.string.widget_choose_goal))
        } else {
          val target = goal.optInt("target", 1).coerceAtLeast(1)
          val completed = goal.optInt("completed")
          val remaining = max(0, target - completed)
          views.setTextViewText(R.id.widget_title, context.getString(R.string.widget_goal_progress, completed, target))
          views.setTextViewText(R.id.widget_author, context.getString(R.string.widget_books_finished))
          views.setViewVisibility(R.id.widget_author, View.VISIBLE)
          views.setViewVisibility(R.id.widget_progress, View.VISIBLE)
          views.setViewVisibility(R.id.widget_progress_row, View.VISIBLE)
          views.setProgressBar(R.id.widget_progress, target, completed.coerceIn(0, target), false)
          views.setTextViewText(R.id.widget_stats, if (remaining == 0) context.getString(R.string.widget_goal_reached) else context.resources.getQuantityString(R.plurals.widget_to_go, remaining, remaining))
          val covers = if (data.optInt("recent_finished_year") == year()) data.optJSONArray("goal_covers") ?: JSONArray() else JSONArray()
          val images = (0 until covers.length()).mapNotNull { index ->
            runCatching {
              val bytes = Base64.decode(covers.getJSONObject(index).getString("image"), Base64.DEFAULT)
              BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
            }.getOrNull()
          }
          if (height >= 214 && images.isNotEmpty()) {
            views.setViewVisibility(R.id.widget_goal_covers, View.VISIBLE)
            // Before Android 12 the tiles keep their 40dp width and 6dp gap: show only those that fit.
            val shown = images.take(if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) 3 else ((width - 18) / 46).coerceIn(1, 3))
            val tileWidth = minOf(72f, (width - 24f) / shown.size - 6, (height - 154) / 1.5f)
            shown.forEach { image ->
              val tile = RemoteViews(context.packageName, R.layout.widget_goal_cover)
              if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                tile.setViewLayoutWidth(R.id.widget_goal_cover, tileWidth, TypedValue.COMPLEX_UNIT_DIP)
                tile.setViewLayoutHeight(R.id.widget_goal_cover, tileWidth * 1.5f, TypedValue.COMPLEX_UNIT_DIP)
              }
              tile.setImageViewBitmap(R.id.widget_goal_cover, image)
              views.addView(R.id.widget_goal_covers, tile)
            }
          } else if (images.isNotEmpty() && !compact) {
            views.setViewVisibility(R.id.widget_cover, View.VISIBLE)
            views.setImageViewBitmap(R.id.widget_cover, images.first())
          }
          if (expanded && images.isEmpty()) {
            val recent = if (data.optInt("recent_finished_year") == year()) data.optJSONArray("recent_finished") ?: JSONArray() else JSONArray()
            val lines = (0 until minOf(4, recent.length())).map { "✓  ${recent.getJSONObject(it).optString("title")}" }
            views.setViewVisibility(R.id.widget_detail, View.VISIBLE)
            views.setTextViewText(R.id.widget_detail, if (lines.isEmpty()) context.getString(R.string.widget_finish_book) else context.getString(R.string.widget_recently_finished) + "\n\n" + lines.joinToString("\n\n"))
          }
        }
      }
      val intent = Intent(context, MainActivity::class.java).apply { action = Intent.ACTION_VIEW; setData(Uri.parse("crosspointsync://widget/$destination")) }
      val open = PendingIntent.getActivity(context, id, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
      views.setOnClickPendingIntent(R.id.widget_root, open)
      return views
    }
    private fun history(context: Context, views: RemoteViews, data: JSONObject, weeks: Int) {
      if (weeks == 0) return
      val dates = data.optJSONArray("history_days") ?: JSONArray()
      val known = (0 until dates.length()).map { dates.optString(it) }.toSet()
      views.setViewVisibility(R.id.widget_history, View.VISIBLE)
      views.removeAllViews(R.id.widget_history)
      for (week in 0 until weeks) {
        val row = RemoteViews(context.packageName, R.layout.widget_history_row)
        for (weekday in 0..6) {
          val cursor = Calendar.getInstance().apply { add(Calendar.DATE, (week - weeks) * 7 + weekday + 1) }
          val read = known.contains(day(cursor))
          val cell = RemoteViews(context.packageName, R.layout.widget_day)
          cell.setTextViewText(R.id.widget_day, cursor.get(Calendar.DAY_OF_MONTH).toString())
          cell.setTextColor(R.id.widget_day, context.getColor(if (read) R.color.widget_day_text else R.color.widget_ink))
          cell.setInt(R.id.widget_day, "setBackgroundResource", if (read) R.drawable.widget_day_read else R.drawable.widget_day_empty)
          cell.setContentDescription(R.id.widget_day, "${day(cursor)}: ${context.getString(if (read) R.string.widget_read else R.string.widget_not_read)}")
          row.addView(R.id.widget_history_row, cell)
        }
        views.addView(R.id.widget_history, row)
      }
    }
  }
}
class StreakWidget : ReadingWidget() { override val focus = "streak" }
class GoalWidget : ReadingWidget() { override val focus = "goal" }
