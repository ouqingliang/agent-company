package com.agentcompany.mobile

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

data class AlertEvent(val category: String, val id: String, val title: String, val body: String, val decisionId: String? = null)

internal fun JSONArray.objects() = (0 until length()).mapNotNull { optJSONObject(it) }

class AlertTracker {
    private val seen = linkedSetOf<Pair<String, String>>()
    private var seeded = false
    val isSeeded: Boolean get() = seeded
    var lastMessageId: Long = 0
        private set

    fun toJson(): String = JSONObject().put("seeded", seeded).put("lastMessageId", lastMessageId)
        .put("seen", JSONArray(seen.map { (category, id) -> "$category:$id" })).toString()

    companion object {
        private const val MAX_SEEN = 1000

        fun fromJson(raw: String): AlertTracker {
            try {
                val state = JSONObject(raw)
                return AlertTracker().apply {
                    seeded = state.getBoolean("seeded")
                    lastMessageId = state.getLong("lastMessageId")
                    val entries = state.getJSONArray("seen")
                    for (i in maxOf(0, entries.length() - MAX_SEEN) until entries.length()) {
                        val parts = entries.getString(i).split(':', limit = 2)
                        if (parts.size != 2 || parts.any { it.isEmpty() }) return AlertTracker()
                        seen.add(parts[0] to parts[1])
                    }
                }
            } catch (_: JSONException) {
                return AlertTracker()
            }
        }
    }

    private fun fresh(category: String, obj: JSONObject): String? {
        val id = obj.optString("id").takeIf { !obj.isNull("id") && it.isNotEmpty() } ?: return null
        if (!seen.add(category to id)) return null
        if (seen.size > MAX_SEEN) seen.remove(seen.first())
        return id
    }

    fun seedFromState(state: JSONObject): List<AlertEvent> {
        val events = buildList {
            addAll(handleDecisions(state.optJSONArray("decisions") ?: JSONArray()))
            state.optJSONArray("ceoMessages")?.objects()?.forEach { handleCeoMessage(it)?.let(::add) }
            addAll(handleCeoInboxPayload(state))
        }
        if (seeded) return events
        seeded = true
        return emptyList()
    }

    fun handleDecisions(decisions: JSONArray) = decisions.objects().mapNotNull { d ->
        if (d.optString("status") != "pending") return@mapNotNull null
        val id = fresh("decision", d) ?: return@mapNotNull null
        AlertEvent("decision", id, "❓ CEO 待老板拍板确认", d.optString("title"), id)
    }

    fun handleCeoMessage(msg: JSONObject): AlertEvent? {
        lastMessageId = maxOf(lastMessageId, msg.optLong("id"))
        val kind = msg.optString("kind")
        val text = msg.optString("content")
        val category = when (kind) {
            "report" -> "ceo_report"
            "alert", "error" -> "p0_alert"
            else -> return null
        }
        val id = fresh(category, msg) ?: return null
        val title = when (kind) {
            "alert" -> "🚨 Agent Company P0 紧急告警"
            "error" -> "⚠️ Agent Company 执行异常告警"
            else -> if (Regex("⚠️|异常|失败").containsMatchIn(text.substringBefore('\n'))) "⚠️ CEO 批次异常汇报" else "📬 CEO 主动汇报已送达"
        }
        return AlertEvent(category, id, title, plain(text, 160))
    }

    fun handleCeoInboxPayload(payload: JSONObject): List<AlertEvent> {
        val items = payload.optJSONArray("ceoInbox")?.objects() ?: listOf(payload)
        return items.mapNotNull { i ->
            if (i.optString("priority") != "urgent" || i.optString("status") != "unread") return@mapNotNull null
            val id = fresh("p0_inbox", i) ?: return@mapNotNull null
            AlertEvent("p0_inbox", id, "🚨 P0 紧急升级 · " + i.optString("from_role").ifBlank { "系统" },
                i.optString("title") + " — " + plain(i.optString("summary"), 130))
        }
    }

    private fun plain(text: String, limit: Int): String {
        val clean = text.replace(Regex("(?s)```.*?```"), " [代码] ").replace(Regex("[#>*_`~-]"), " ")
            .replace(Regex("\\s+"), " ").trim()
        return if (clean.length > limit) clean.take(limit) + "…" else clean
    }
}
