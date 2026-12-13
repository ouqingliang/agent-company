package com.agentcompany.mobile

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class AlertTrackerTest {
    private fun decision(id: String, status: String = "pending") = JSONObject()
        .put("id", id).put("title", "上线窗口").put("status", status).put("objective_id", "交付")
    private fun message(id: Int, kind: String, text: String) = JSONObject()
        .put("id", id).put("kind", kind).put("content", text)
    private fun item(id: Int, priority: String = "urgent", status: String = "unread") = JSONObject()
        .put("id", id).put("priority", priority).put("status", status)
        .put("from_role", "ops").put("title", "服务").put("summary", "等待恢复")
    private fun rows(vararg values: JSONObject) = JSONArray(values.toList())

    @Test fun startupIsSilentAndReconnectOnlyEmitsNewItems() {
        val t = AlertTracker()
        val state = JSONObject().put("decisions", rows(decision("old")))
            .put("ceoMessages", rows(message(1, "report", "已交付"), message(2, "error", "原异常")))
            .put("ceoInbox", rows(item(1)))
        assertTrue(t.seedFromState(state).isEmpty())
        state.getJSONArray("decisions").put(decision("new"))
        state.getJSONArray("ceoMessages").put(message(3, "alert", "新告警"))
        state.getJSONArray("ceoInbox").put(item(3))
        assertEquals(listOf("decision", "p0_alert", "p0_inbox"), t.seedFromState(state).map { it.category })
        assertTrue(t.seedFromState(state).isEmpty())
        assertEquals(3L, t.lastMessageId)
        assertTrue(t.handleDecisions(rows(decision("new"))).isEmpty())
    }

    @Test fun onlyPendingDecisionsHaveNavigation() {
        val t = AlertTracker()
        val d = t.handleDecisions(rows(decision("done", "confirmed"), decision("d1"), decision("d1"))).single()
        assertEquals("d1", d.decisionId)
        assertEquals("❓ CEO 待老板拍板确认", d.title)
        assertEquals("上线窗口", d.body)
    }

    @Test fun emptyConversationRetainsItsBaselineAtCursorZero() {
        val t = AlertTracker()
        assertTrue(t.seedFromState(JSONObject()).isEmpty())
        assertTrue(t.isSeeded)
        assertEquals(0L, t.lastMessageId)
        val messages = JSONArray((1..22).map { id ->
            val kind = when (id) {
                1 -> "alert"
                22 -> "report"
                else -> "chat"
            }
            message(id, kind, "离线消息")
        })
        val events = t.seedFromState(JSONObject().put("ceoMessages", messages))
        assertEquals(listOf("p0_alert:1", "ceo_report:22"), events.map { it.category + ":" + it.id })
        assertEquals(22L, t.lastMessageId)
    }

    @Test fun restoredTrackerDeliversOnlyNewMessagesDecisionsAndInbox() {
        val t = AlertTracker()
        val snapshot = JSONObject().put("decisions", rows(decision("old:decision")))
            .put("ceoMessages", rows(message(1, "report", "原汇报"))).put("ceoInbox", rows(item(1)))
        t.seedFromState(snapshot)
        val restored = AlertTracker.fromJson(t.toJson())
        assertTrue(restored.isSeeded)
        assertEquals(1L, restored.lastMessageId)
        snapshot.getJSONArray("decisions").put(decision("new:decision"))
        snapshot.getJSONArray("ceoMessages").put(message(2, "report", "新汇报"))
        snapshot.getJSONArray("ceoInbox").put(item(2))
        assertEquals(listOf("decision:new:decision", "ceo_report:2", "p0_inbox:2"),
            restored.seedFromState(snapshot).map { it.category + ":" + it.id })
        assertTrue(AlertTracker.fromJson(restored.toJson()).seedFromState(snapshot).isEmpty())
    }

    @Test fun persistedHistoryKeepsTheNewestThousandAndInvalidStateStartsFresh() {
        val t = AlertTracker()
        for (id in 1..1001) t.handleCeoMessage(message(id, "report", "汇报"))
        val seen = JSONObject(t.toJson()).getJSONArray("seen")
        assertEquals(1000, seen.length())
        assertEquals("ceo_report:2", seen.getString(0))
        assertEquals("ceo_report:1001", seen.getString(999))
        assertFalse(AlertTracker.fromJson("bad json").isSeeded)
    }

    @Test fun reportsAndAlertsHaveSeparateDeduplicationAndReadableBodies() {
        val t = AlertTracker()
        val normal = message(1, "report", "# 已交付\n此前的失败已修复")
        assertEquals("📬 CEO 主动汇报已送达", t.handleCeoMessage(normal)?.title)
        assertNull(t.handleCeoMessage(normal))
        assertEquals("⚠️ CEO 批次异常汇报", t.handleCeoMessage(message(2, "report", "批次失败"))?.title)
        val p0 = t.handleCeoMessage(message(1, "alert", "**服务**  异常"))!!
        assertEquals("服务 异常", p0.body)
        assertTrue(p0.title.contains("P0"))
        assertEquals("⚠️ Agent Company 执行异常告警", t.handleCeoMessage(message(4, "error", "失败"))?.title)
        assertNull(t.handleCeoMessage(message(4, "error", "失败")))
        assertNull(t.handleCeoMessage(message(5, "chat", "普通对话")))
    }

    @Test fun unreadUrgentInboxAcceptsItemOrBatch() {
        val t = AlertTracker()
        assertEquals("🚨 P0 紧急升级 · ops", t.handleCeoInboxPayload(item(7)).single().title)
        val payload = JSONObject().put("ceoInbox", rows(item(7), item(8, "normal"), item(9, status = "processed"), item(10)))
        assertEquals(listOf("10"), t.handleCeoInboxPayload(payload).map { it.id })
        assertTrue(t.handleCeoInboxPayload(JSONObject().put("processedCount", 2)).isEmpty())
    }
}
