package com.kadaliao.dshbots

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.webkit.CookieManager
import androidx.core.app.ActivityCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.GoogleApiAvailabilityLight
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import java.io.File

/** The app's side of notifications on Android (`dshbots/push`, the same calls as ios/Runner/PushPlugin.swift). */
class MainActivity : FlutterActivity() {
    companion object {
        const val ROUTE_EXTRA = "dshbots.route"
        private const val PERMISSION_REQUEST = 7801
        private const val DINGTALK_PACKAGE = "com.alibaba.android.rimet"
        private val ALLOWED_DINGTALK_SCHEMES = setOf("dingtalk", "dingtalkclient")
    }

    private var channel: MethodChannel? = null
    private var launchRoute: Map<String, String>? = null
    private var dartListens = false
    private var permissionResult: MethodChannel.Result? = null
    private var authLinkChannel: MethodChannel? = null
    private var launchAuthLink: String? = null
    private var dartListensAuthLink = false
    private var appUpdateChannel: MethodChannel? = null
    private var pdfRendererPlugin: PdfRendererPlugin? = null

    @Suppress("UNCHECKED_CAST", "DEPRECATION")
    private fun routeOf(intent: Intent?): Map<String, String>? = intent?.getSerializableExtra(ROUTE_EXTRA) as? HashMap<String, String>

    private fun authLinkOf(intent: Intent?): String? {
        val uri = intent?.data ?: return null
        return if (uri.scheme.equals("dshbots", ignoreCase = true)) uri.toString() else null
    }

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        try {
            CookieManager.getInstance().setAcceptCookie(true)
        } catch (_: Exception) {
            // Best-effort cookie manager initialization; WebView may be unavailable on headless test hosts.
        }
        launchRoute = routeOf(intent)
        launchAuthLink = authLinkOf(intent)
        authLinkChannel = MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "dshbots/auth_link").apply {
            setMethodCallHandler { call, result ->
                when (call.method) {
                    "takeLaunchLink" -> {
                        dartListensAuthLink = true
                        result.success(launchAuthLink)
                        launchAuthLink = null
                    }
                    else -> result.notImplemented()
                }
            }
        }
        val store = PushStore(this)
        channel = MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "dshbots/push").apply {
            setMethodCallHandler { call, result ->
                when (call.method) {
                    "permission" -> result.success(permission())
                    "requestPermission" -> {
                        if (Build.VERSION.SDK_INT >= 33 && permission() != "granted") {
                            permissionResult = result
                            ActivityCompat.requestPermissions(this@MainActivity, arrayOf(Manifest.permission.POST_NOTIFICATIONS), PERMISSION_REQUEST)
                        } else {
                            result.success(NotificationManagerCompat.from(this@MainActivity).areNotificationsEnabled())
                        }
                    }
                    "token" -> token(store, result)
                    "saveKeys" -> {
                        val a = call.arguments as? Map<*, *>
                        val id = a?.get("id") as? String
                        val computer = a?.get("computerId") as? String
                        val d = a?.get("d") as? String
                        val p = a?.get("p") as? String
                        val auth = a?.get("auth") as? String
                        if (id == null || computer == null || d == null || p == null || auth == null) {
                            result.error("args", "id, computerId, d, p and auth", null)
                        } else {
                            store.save(id, computer, d, p, auth)
                            result.success(null)
                        }
                    }
                    "deleteKeys" -> {
                        ((call.arguments as? Map<*, *>)?.get("id") as? String)?.let { store.delete(it) }
                        result.success(null)
                    }
                    "openSettings" -> {
                        startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName))
                        result.success(null)
                    }
                    "showing" -> {
                        PushService.showing = (call.arguments as? Map<*, *>)?.get("computer") as? String
                        result.success(null)
                    }
                    "setBadge" -> result.success(null)
                    "takeLaunchRoute" -> {
                        dartListens = true
                        result.success(launchRoute)
                        launchRoute = null
                    }
                    else -> result.notImplemented()
                }
            }
        }
        PushService.ensureChannels(this)
        appUpdateChannel = MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "dshbots/app_update").apply {
            setMethodCallHandler { call, result ->
                when (call.method) {
                    "getInstalledVersion" -> result.success(installedVersionInfo())
                    "canRequestPackageInstalls" -> {
                        val allowed = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                            packageManager.canRequestPackageInstalls()
                        } else {
                            true
                        }
                        result.success(allowed)
                    }
                    "openInstallPermissionSettings" -> {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                            val settingsIntent = Intent(
                                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                Uri.parse("package:$packageName")
                            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                            startActivity(settingsIntent)
                        }
                        result.success(null)
                    }
                    "installApk" -> {
                        val path = (call.arguments as? Map<*, *>)?.get("path") as? String
                        result.success(installApk(path))
                    }
                    "launchDingTalkUri" -> {
                        flushWebViewCookies()
                        val url = (call.arguments as? String)
                            ?: (call.arguments as? Map<*, *>)?.get("url") as? String
                        result.success(launchDingTalkUri(url))
                    }
                    "enableWebViewCookies" -> {
                        result.success(enableWebViewCookies())
                    }
                    "flushWebViewCookies" -> {
                        result.success(flushWebViewCookies())
                    }
                    else -> result.notImplemented()
                }
            }
        }
        pdfRendererPlugin?.dispose()
        pdfRendererPlugin = PdfRendererPlugin(flutterEngine.dartExecutor.binaryMessenger)
    }

    override fun onDestroy() {
        pdfRendererPlugin?.dispose()
        pdfRendererPlugin = null
        super.onDestroy()
    }

    /** `granted`, `denied`, or `default` (Android 13+ and not asked yet). */
    private fun permission(): String {
        if (NotificationManagerCompat.from(this).areNotificationsEnabled()) return "granted"
        if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED &&
            !getSharedPreferences("dshbots_push", MODE_PRIVATE).getBoolean("asked", false)) return "default"
        return "denied"
    }

    private fun token(store: PushStore, result: MethodChannel.Result) {
        // No Firebase project configured (res/values/firebase.xml): no notifications on Android.
        if (FirebaseApp.getApps(this).isEmpty()) return result.success(null)
        // No Google Play services (most phones sold in China): FCM cannot deliver anything here.
        if (GoogleApiAvailabilityLight.getInstance().isGooglePlayServicesAvailable(this) != ConnectionResult.SUCCESS) {
            return result.success(mapOf("missing" to "gms"))
        }
        FirebaseMessaging.getInstance().token.addOnCompleteListener { task ->
            val t = if (task.isSuccessful) task.result else store.token
            if (t != null) store.token = t
            result.success(t?.let { mapOf("token" to it, "env" to "fcm") })
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != PERMISSION_REQUEST) return
        getSharedPreferences("dshbots_push", MODE_PRIVATE).edit().putBoolean("asked", true).apply()
        permissionResult?.success(grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED)
        permissionResult = null
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        authLinkOf(intent)?.let { link ->
            if (dartListensAuthLink) authLinkChannel?.invokeMethod("link", link) else launchAuthLink = link
        }
        val route = routeOf(intent) ?: return
        if (dartListens) channel?.invokeMethod("tap", route) else launchRoute = route
    }

    @Suppress("DEPRECATION")
    private fun installedVersionInfo(): Map<String, Any> {
        val pkgInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            packageManager.getPackageInfo(packageName, PackageManager.PackageInfoFlags.of(0))
        } else {
            packageManager.getPackageInfo(packageName, 0)
        }
        val buildNumber = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            pkgInfo.longVersionCode
        } else {
            pkgInfo.versionCode.toLong()
        }
        return mapOf(
            "versionName" to (pkgInfo.versionName ?: ""),
            "buildNumber" to buildNumber,
            "bundleId" to packageName,
            "platform" to "android",
        )
    }

    private fun installApk(rawPath: String?): Boolean {
        if (rawPath.isNullOrBlank()) return false
        return try {
            val allowedDir = File(cacheDir, "app_updates").canonicalFile
            val targetFile = File(rawPath).canonicalFile
            val allowedPrefix = allowedDir.path + File.separator
            if (!targetFile.path.startsWith(allowedPrefix) || !targetFile.isFile) {
                return false
            }
            val uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", targetFile)
            val installIntent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            startActivity(installIntent)
            true
        } catch (_: Exception) {
            false
        }
    }

    private fun enableWebViewCookies(): Boolean {
        return try {
            val cm = CookieManager.getInstance()
            cm.setAcceptCookie(true)
            cm.flush()
            true
        } catch (_: Exception) {
            false
        }
    }

    private fun flushWebViewCookies(): Boolean {
        return try {
            CookieManager.getInstance().flush()
            true
        } catch (_: Exception) {
            false
        }
    }

    private fun launchDingTalkUri(rawUrl: String?): Boolean {
        val url = rawUrl?.trim().orEmpty()
        if (url.isEmpty()) return false
        val lower = url.lowercase()
        val isIntent = lower.startsWith("intent://")
        val isDirectScheme = lower.startsWith("dingtalk://") || lower.startsWith("dingtalkclient://")
        if (!isIntent && !isDirectScheme) return false

        return try {
            if (isIntent) {
                val parsed = Intent.parseUri(url, Intent.URI_INTENT_SCHEME)
                val targetPackage = parsed.`package`?.trim()
                val dataScheme = parsed.data?.scheme?.trim()?.lowercase()
                if (!DINGTALK_PACKAGE.equals(targetPackage, ignoreCase = true) ||
                    dataScheme == null ||
                    dataScheme !in ALLOWED_DINGTALK_SCHEMES
                ) {
                    return false
                }
                // Strip selector, explicit component, clipData, and arbitrary flags to prevent
                // arbitrary component launch or intent redirection vulnerabilities.
                parsed.selector = null
                parsed.component = null
                parsed.clipData = null
                parsed.action = Intent.ACTION_VIEW
                parsed.setPackage(DINGTALK_PACKAGE)
                parsed.flags = Intent.FLAG_ACTIVITY_NEW_TASK
                parsed.addCategory(Intent.CATEGORY_BROWSABLE)
                try {
                    startActivity(parsed)
                    true
                } catch (_: ActivityNotFoundException) {
                    val fallbackIntent = Intent(Intent.ACTION_VIEW, parsed.data).apply {
                        addCategory(Intent.CATEGORY_BROWSABLE)
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    try {
                        startActivity(fallbackIntent)
                        true
                    } catch (_: Exception) {
                        false
                    }
                }
            } else {
                val parsedUri = Uri.parse(url)
                val scheme = parsedUri.scheme?.trim()?.lowercase()
                if (scheme == null || scheme !in ALLOWED_DINGTALK_SCHEMES) {
                    return false
                }
                val directIntent = Intent(Intent.ACTION_VIEW, parsedUri).apply {
                    setPackage(DINGTALK_PACKAGE)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                try {
                    startActivity(directIntent)
                    true
                } catch (_: ActivityNotFoundException) {
                    val fallbackIntent = Intent(Intent.ACTION_VIEW, parsedUri).apply {
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    try {
                        startActivity(fallbackIntent)
                        true
                    } catch (_: Exception) {
                        false
                    }
                }
            }
        } catch (_: Exception) {
            false
        }
    }
}
