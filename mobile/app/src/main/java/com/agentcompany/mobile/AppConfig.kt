package com.agentcompany.mobile

import android.content.Context
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

data class AppConfig(val serverUrl: String, val authToken: String, val notifyEnabled: Boolean) {
    fun save(context: Context) {
        context.getSharedPreferences("connection", Context.MODE_PRIVATE).edit()
            .putString("serverUrl", serverUrl).putString("authToken", authToken)
            .putBoolean("notifyEnabled", notifyEnabled).apply()
    }

    fun owns(url: String): Boolean {
        val base = serverUrl.toHttpUrlOrNull() ?: return false
        val target = url.toHttpUrlOrNull() ?: return false
        return base.scheme == target.scheme && base.host == target.host && base.port == target.port
    }

    companion object {
        const val CHANNEL_SERVICE = "agent_company_service"
        const val CHANNEL_ALERTS = "agent_company_alerts"
        fun load(context: Context): AppConfig {
            val prefs = context.getSharedPreferences("connection", Context.MODE_PRIVATE)
            return AppConfig(prefs.getString("serverUrl", "").orEmpty().trim().trimEnd('/'),
                prefs.getString("authToken", "").orEmpty(), prefs.getBoolean("notifyEnabled", true))
        }

        fun normalizeUrl(text: String): String? {
            val url = text.trim().toHttpUrlOrNull() ?: return null
            if (url.username.isNotEmpty() || url.password.isNotEmpty() || url.query != null || url.fragment != null) return null
            return url.toString().trimEnd('/')
        }
    }
}
