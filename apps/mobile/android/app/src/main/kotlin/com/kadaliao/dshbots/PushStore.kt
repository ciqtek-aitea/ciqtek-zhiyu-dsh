package com.kadaliao.dshbots

import android.content.Context
import android.util.Base64
import org.json.JSONObject

/** The keys per relay endpoint, and the FCM token, in the app's private storage (the service reads them while the app is closed). */
class PushStore(context: Context) {
    private val prefs = context.getSharedPreferences("dshbots_push", Context.MODE_PRIVATE)

    private fun b64(s: String): ByteArray = Base64.decode(s, Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)

    fun save(id: String, computerId: String, d: String, p: String, auth: String) {
        prefs.edit().putString("keys.$id", JSONObject(mapOf("computerId" to computerId, "d" to d, "p" to p, "auth" to auth)).toString()).apply()
    }

    fun keys(id: String): WebPush.Keys? {
        val text = prefs.getString("keys.$id", null) ?: return null
        return try {
            val j = JSONObject(text)
            WebPush.Keys(j.getString("computerId"), b64(j.getString("d")), b64(j.getString("p")), b64(j.getString("auth")))
        } catch (e: Exception) {
            null
        }
    }

    fun delete(id: String) {
        prefs.edit().remove("keys.$id").apply()
    }

    var token: String?
        get() = prefs.getString("token", null)
        set(value) {
            prefs.edit().putString("token", value).apply()
        }
}
