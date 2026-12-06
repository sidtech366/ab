package com.sidtech.automationsuite

import android.app.Activity
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.widget.ProgressBar
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.FileProvider
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

data class UpdateInfo(val versionCode: Int, val versionName: String, val apkUrl: String, val notes: String)

/**
 * Self-update from GitHub Releases.
 * version.json (published by the workflow): {versionCode, versionName, apkUrl, notes}
 */
object UpdateManager {
    const val EXTRA_DO_UPDATE = "do_update"
    private const val CHANNEL = "app_updates"
    private const val NOTIF_ID = 7001
    private const val WORK = "update_check"

    private val main = Handler(Looper.getMainLooper())

    /** Blocking – call off the main thread. Returns info only if newer than the installed build. */
    fun fetchNewer(): UpdateInfo? = try {
        val conn = (URL(BuildConfig.UPDATE_JSON_URL + "?t=" + System.currentTimeMillis())
            .openConnection() as HttpURLConnection).apply {
            connectTimeout = 10_000; readTimeout = 10_000
            useCaches = false; instanceFollowRedirects = true
        }
        val body = conn.inputStream.bufferedReader().use { it.readText() }
        val j = JSONObject(body)
        val info = UpdateInfo(j.getInt("versionCode"), j.optString("versionName"),
            j.getString("apkUrl"), j.optString("notes"))
        if (info.versionCode > BuildConfig.VERSION_CODE) info else null
    } catch (e: Exception) { null }

    /* ---------------- background check + notification ---------------- */

    fun schedule(ctx: Context) {
        val req = PeriodicWorkRequestBuilder<UpdateWorker>(6, TimeUnit.HOURS)
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .build()
        WorkManager.getInstance(ctx).enqueueUniquePeriodicWork(WORK, ExistingPeriodicWorkPolicy.KEEP, req)
    }

    fun notify(ctx: Context, info: UpdateInfo) {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= 26) {
            nm.createNotificationChannel(NotificationChannel(CHANNEL, "App updates", NotificationManager.IMPORTANCE_HIGH))
        }
        val open = Intent(ctx, MainActivity::class.java)
            .putExtra(EXTRA_DO_UPDATE, true)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        val pi = PendingIntent.getActivity(ctx, 0, open,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val n = NotificationCompat.Builder(ctx, CHANNEL)
            .setSmallIcon(android.R.drawable.stat_sys_download_done)
            .setContentTitle("नया अपडेट उपलब्ध – v${info.versionName}")
            .setContentText("अपडेट करने के लिए टैप करें")
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(pi)
            .build()
        try { NotificationManagerCompat.from(ctx).notify(NOTIF_ID, n) } catch (_: SecurityException) {}
    }

    /* ---------------- foreground flow ---------------- */

    /** On app open: check, then show dialog (or start right away if opened from the notification). */
    fun checkOnLaunch(act: Activity, startImmediately: Boolean) {
        thread {
            val info = fetchNewer() ?: run {
                if (startImmediately) main.post { Toast.makeText(act, "ऐप पहले से अपडेटेड है", Toast.LENGTH_SHORT).show() }
                return@thread
            }
            main.post {
                if (act.isFinishing) return@post
                if (startImmediately) download(act, info)
                else AlertDialog.Builder(act)
                    .setTitle("नया अपडेट – v${info.versionName}")
                    .setMessage((if (info.notes.isNotBlank()) info.notes + "\n\n" else "") +
                        "अभी वर्ज़न: v${BuildConfig.VERSION_NAME}")
                    .setPositiveButton("अपडेट करें") { _, _ -> download(act, info) }
                    .setNegativeButton("बाद में", null)
                    .show()
            }
        }
    }

    private fun download(act: Activity, info: UpdateInfo) {
        val bar = ProgressBar(act, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100; setPadding(48, 24, 48, 24)
        }
        val dlg = AlertDialog.Builder(act).setTitle("अपडेट डाउनलोड हो रहा है…")
            .setView(bar).setCancelable(false).show()

        thread {
            try {
                val dir = File(act.cacheDir, "updates").apply { mkdirs(); listFiles()?.forEach { it.delete() } }
                val out = File(dir, "update-${info.versionCode}.apk")
                val conn = URL(info.apkUrl).openConnection() as HttpURLConnection
                conn.instanceFollowRedirects = true
                val total = conn.contentLength
                conn.inputStream.use { input ->
                    out.outputStream().use { o ->
                        val buf = ByteArray(64 * 1024); var done = 0L; var n: Int
                        while (input.read(buf).also { n = it } > 0) {
                            o.write(buf, 0, n); done += n
                            if (total > 0) { val p = (done * 100 / total).toInt(); main.post { bar.progress = p } }
                        }
                    }
                }
                main.post { dlg.dismiss(); install(act, out) }
            } catch (e: Exception) {
                main.post { dlg.dismiss(); Toast.makeText(act, "डाउनलोड नहीं हुआ: ${e.message}", Toast.LENGTH_LONG).show() }
            }
        }
    }

    private var pendingApk: File? = null

    private fun install(act: Activity, apk: File) {
        if (Build.VERSION.SDK_INT >= 26 && !act.packageManager.canRequestPackageInstalls()) {
            pendingApk = apk
            AlertDialog.Builder(act)
                .setTitle("एक बार की परमिशन")
                .setMessage("अपडेट इंस्टॉल करने के लिए \"Allow from this source\" चालू करें, फिर वापस आएँ।")
                .setPositiveButton("Settings खोलें") { _, _ ->
                    act.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:${act.packageName}")))
                }
                .setNegativeButton("Cancel", null)
                .show()
            return
        }
        val uri = FileProvider.getUriForFile(act, "${act.packageName}.fileprovider", apk)
        act.startActivity(Intent(Intent.ACTION_VIEW)
            .setDataAndType(uri, "application/vnd.android.package-archive")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK))
    }

    /** Call from onResume: continues the install after the user grants the permission. */
    fun resumePendingInstall(act: Activity) {
        val apk = pendingApk ?: return
        if (Build.VERSION.SDK_INT >= 26 && act.packageManager.canRequestPackageInstalls()) {
            pendingApk = null
            install(act, apk)
        }
    }
}

class UpdateWorker(ctx: Context, params: WorkerParameters) : Worker(ctx, params) {
    override fun doWork(): Result {
        UpdateManager.fetchNewer()?.let { UpdateManager.notify(applicationContext, it) }
        return Result.success()
    }
}
