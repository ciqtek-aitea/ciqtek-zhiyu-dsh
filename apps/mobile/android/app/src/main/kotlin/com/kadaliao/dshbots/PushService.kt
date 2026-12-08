package com.kadaliao.dshbots

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Base64
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import org.json.JSONObject

/**
 * A notification from Bots, as FCM delivers it (a data message from the relay: `e`, the ciphertext, and `s`, which
 * registration): decrypted with the keys the app kept (PushStore) and shown. A tap opens the app at `route`.
 */
class PushService : FirebaseMessagingService() {
    override fun onNewToken(token: String) {
        PushStore(this).token = token
    }

    override fun onMessageReceived(message: RemoteMessage) {
        val e = message.data["e"] ?: return
        val s = message.data["s"] ?: return
        show(this, e, s)
    }

    companion object {
        /** The computer the app is open on and connected to: its bots' replies are already on screen. */
        @Volatile
        var showing: String? = null

        val CHANNELS = listOf("asks", "tasks", "messages", "test")

        fun ensureChannels(context: Context) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
            val zh = context.resources.configuration.locales[0].language == "zh"
            val manager = context.getSystemService(NotificationManager::class.java)
            val names = if (zh) mapOf("asks" to "提问与审批", "tasks" to "任务", "messages" to "Bot 的回复", "test" to "测试")
            else mapOf("asks" to "Questions and approvals", "tasks" to "Tasks", "messages" to "Bot replies", "test" to "Tests")
            for (id in CHANNELS) {
                val importance = if (id == "asks") NotificationManager.IMPORTANCE_HIGH else NotificationManager.IMPORTANCE_DEFAULT
                manager.createNotificationChannel(NotificationChannel(id, names[id], importance))
            }
        }

        fun show(context: Context, e: String, s: String) {
            val keys = PushStore(context).keys(s) ?: return
            val p = try {
                JSONObject(String(WebPush.decrypt(Base64.decode(e, Base64.DEFAULT), keys), Charsets.UTF_8))
            } catch (ex: Exception) {
                return
            }
            ensureChannels(context)
            val kind = p.optString("kind")
            if (kind == "message" && keys.computerId == showing) return
            val route = HashMap<String, String>()
            route["computer"] = keys.computerId
            for (k in listOf("kind", "bot", "ask", "task", "msg", "topic")) p.optString(k).takeIf { it.isNotEmpty() }?.let { route[k] = it.take(80) }
            val intent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(MainActivity.ROUTE_EXTRA, route)
            }
            val tag = "${keys.computerId}:${p.optString("bot")}:${p.optString("ask").ifEmpty { p.optString("task") }}"
            val pending = PendingIntent.getActivity(context, tag.hashCode(), intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            val channel = when (kind) {
                "ask" -> "asks"
                "task" -> "tasks"
                "message" -> "messages"
                else -> "test"
            }
            val n = NotificationCompat.Builder(context, channel)
                .setSmallIcon(R.drawable.ic_stat_notify)
                .setContentTitle(p.optString("title").take(120))
                .setContentText(p.optString("body").take(400))
                .setStyle(NotificationCompat.BigTextStyle().bigText(p.optString("body").take(400)))
                .setAutoCancel(true)
                .setContentIntent(pending)
                .setGroup("${keys.computerId}:${p.optString("bot")}")
                .setPriority(if (kind == "ask") NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_DEFAULT)
                .apply { if (p.has("badge")) setNumber(p.optInt("badge")) }
                .build()
            try {
                NotificationManagerCompat.from(context).notify(tag, 1, n)
            } catch (ex: SecurityException) {
                // No permission to post notifications.
            }
        }
    }
}
