package com.agentcompany.mobile

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.core.app.ServiceCompat
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class SseMonitorService : Service() {
    companion object {
        const val ACTION_TEST_NOTIFY = "com.agentcompany.mobile.TEST_NOTIFY"
        const val ACTION_RECONNECT = "com.agentcompany.mobile.RECONNECT"
        const val EXTRA_DECISION_ID = "extra_decision_id"
        const val EXTRA_SETTINGS = "extra_settings"
        const val ACTION_CHAT = "com.agentcompany.mobile.CHAT"
        private const val SERVICE_ID = 1
    }

    private val main = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor()
    private val http = OkHttpClient.Builder().followRedirects(false).build()
    private val notifications by lazy { getSystemService(NotificationManager::class.java) }
    private val connectivity by lazy { getSystemService(ConnectivityManager::class.java) }
    private val alertState by lazy { getSharedPreferences("alert_state", MODE_PRIVATE) }
    private var settings: AppConfig? = null
    private var tracker = AlertTracker()
    private var attempt = 0
    private var unauthorized = false
    @Volatile private var generation = 0
    private val retry = Runnable { connect() }
    private var network: Network? = null
    private val networkChanges = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(available: Network) {
            if (network == available) return
            network = available
            if (settings != null && !unauthorized) connect()
        }
        override fun onLost(lost: Network) {
            if (lost == network) { network = null; invalidateConnection() }
        }
    }

    override fun onCreate() {
        super.onCreate()
        notifications.createNotificationChannel(NotificationChannel(AppConfig.CHANNEL_SERVICE, "后台连接", NotificationManager.IMPORTANCE_LOW))
        val alerts = NotificationChannel(AppConfig.CHANNEL_ALERTS, "审批、汇报与紧急告警", NotificationManager.IMPORTANCE_HIGH).apply {
            enableVibration(true)
            lockscreenVisibility = Notification.VISIBILITY_PRIVATE
            setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION),
                AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_NOTIFICATION).build())
        }
        notifications.createNotificationChannel(alerts)
        connectivity.registerDefaultNetworkCallback(networkChanges, main)
    }

    private fun openApp(event: AlertEvent? = null): PendingIntent {
        val intent = Intent(this, MainActivity::class.java).apply {
            action = ACTION_CHAT
            data = Uri.Builder().scheme("agentcompany").authority("notification")
                .appendPath(event?.category ?: "service").appendPath(event?.id ?: "status").build()
            putExtra(EXTRA_DECISION_ID, event?.decisionId)
            putExtra(EXTRA_SETTINGS, event == null && unauthorized)
            addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        }
        return PendingIntent.getActivity(this, 0, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }

    private fun serviceNotice(text: String) = Notification.Builder(this, AppConfig.CHANNEL_SERVICE)
        .setSmallIcon(R.drawable.ic_stat_notify).setContentTitle("Agent Company").setContentText(text)
        .setContentIntent(openApp()).setOnlyAlertOnce(true).setOngoing(true).build()

    private fun notifyAlert(event: AlertEvent, test: Boolean = false) {
        if ((!test && MainActivity.isForeground) || !notifications.areNotificationsEnabled()) return
        val notice = Notification.Builder(this, AppConfig.CHANNEL_ALERTS)
            .setSmallIcon(R.drawable.ic_stat_notify).setContentTitle(event.title).setContentText(event.body)
            .setStyle(Notification.BigTextStyle().bigText(event.body)).setVisibility(Notification.VISIBILITY_PRIVATE)
            .setContentIntent(openApp(event)).setAutoCancel(true).build()
        notifications.notify(event.category + ":" + event.id, 2, notice)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val config = AppConfig.load(this)
        val type = if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING else 0
        ServiceCompat.startForeground(this, SERVICE_ID, serviceNotice(if (unauthorized) "访问口令失效，点击重新设置" else "后台通知已开启"), type)
        if (intent?.action == ACTION_TEST_NOTIFY) notifyAlert(AlertEvent("test", "test", "🔔 手机弹窗测试", "Agent Company 原生通知已送达"), true)
        if (!config.notifyEnabled || config.serverUrl.isEmpty()) { stopSelf(startId); return START_NOT_STICKY }
        val changed = settings != config
        if (changed) synchronized(alertState) {
            if (settings?.serverUrl != config.serverUrl) {
                tracker = if (settings == null && alertState.getString("serverUrl", null) == config.serverUrl) {
                    AlertTracker.fromJson(alertState.getString("trackerJson", null).orEmpty())
                } else {
                    alertState.edit().clear().apply()
                    AlertTracker()
                }
            }
            settings = config
        }
        if (changed || intent?.action == ACTION_RECONNECT) {
            attempt = 0
            unauthorized = false
            connect()
        }
        return START_STICKY
    }

    private fun invalidateConnection() {
        generation++
        main.removeCallbacks(retry)
        http.dispatcher.cancelAll()
    }

    private fun persistTracker(expectedServerUrl: String, alerts: AlertTracker) {
        synchronized(alertState) {
            if (tracker !== alerts || settings?.serverUrl != expectedServerUrl) return
            alertState.edit().putString("serverUrl", expectedServerUrl).putString("trackerJson", alerts.toJson()).commit()
        }
    }

    private fun connect() {
        val config = settings ?: return
        invalidateConnection()
        val epoch = generation
        val alerts = tracker
        worker.execute {
            val client = http.newBuilder().addInterceptor { chain ->
                if (epoch != generation) throw IOException("Connection replaced")
                val builder = chain.request().newBuilder()
                if (config.authToken.isNotEmpty()) builder.header("Authorization", "Bearer " + config.authToken)
                chain.proceed(builder.build())
            }.build()
            fun publish(events: List<AlertEvent>) {
                if (events.isNotEmpty()) {
                    // Let pending Activity lifecycle callbacks run before deciding whether to notify.
                    val delivered = CountDownLatch(1)
                    main.post {
                        try {
                            if (settings != null && tracker === alerts) events.forEach { notifyAlert(it) }
                        } finally {
                            delivered.countDown()
                        }
                    }
                    delivered.await()
                }
                persistTracker(config.serverUrl, alerts)
            }
            fun json(path: String): JSONObject = client.newCall(Request.Builder().url(config.serverUrl + path).build())
                .execute().use { JSONObject(checked(it).body!!.string()) }

            fun allRows(endpoint: String, key: String): JSONArray {
                val rows = JSONArray()
                do {
                    val page = json(endpoint + "&limit=200&offset=" + rows.length())
                    val items = page.getJSONArray(key)
                    items.objects().forEach { rows.put(it) }
                } while (items.length() > 0 && page.optBoolean("hasMore"))
                return rows
            }

            fun resync() {
                val state = json("/api/state?view=lite")
                state.put("ceoInbox", allRows("/api/ceo-inbox?status=unread", "ceoInbox"))
                if (state.getJSONArray("decisions").length() >= 10)
                    state.put("decisions", allRows("/api/decisions?status=pending", "decisions"))
                val messages = state.getJSONArray("ceoMessages").objects().toMutableList()
                val since = alerts.lastMessageId
                var more = state.optBoolean("ceoMessagesHasMore")
                while (alerts.isSeeded && more && messages.isNotEmpty() && messages.first().getLong("id") > since) {
                    val firstId = messages.first().getLong("id")
                    val page = json("/api/ceo/messages?lite=1&limit=100&beforeId=$firstId")
                    val older = page.getJSONArray("messages").objects()
                    if (older.isEmpty() || older.first().getLong("id") >= firstId) break
                    messages.addAll(0, older.filter { it.getLong("id") > since })
                    more = page.optBoolean("hasMore") && older.first().getLong("id") > since
                }
                if (alerts.isSeeded) state.put("ceoMessages", JSONArray(messages.filter { it.getLong("id") > since }))
                if (generation == epoch) publish(alerts.seedFromState(state))
            }

            try {
                resync()
                val stream = client.newBuilder().readTimeout(0, TimeUnit.MILLISECONDS).build()
                val request = Request.Builder().url(config.serverUrl + "/api/events").header("Accept", "text/event-stream").build()
                stream.newCall(request).execute().use { response ->
                    val source = checked(response).body!!.source()
                    var event = ""
                    val data = mutableListOf<String>()
                    while (epoch == generation) {
                        val line = source.readUtf8Line() ?: break
                        when {
                            line.startsWith("event:") -> event = line.substring(6).trim()
                            line.startsWith("data:") -> data.add(line.substring(5).removePrefix(" "))
                            line.isEmpty() -> {
                                if (event == "hello") {
                                    // The stream now buffers new events while we close the snapshot/subscription gap.
                                    resync()
                                    main.post { if (epoch == generation) {
                                        attempt = 0
                                        notifications.notify(SERVICE_ID, serviceNotice("实时通知已连接"))
                                    } }
                                } else if (data.isNotEmpty() && event in setOf("decisions_updated", "ceo_message", "ceo_inbox_updated")) {
                                    val payload = JSONObject(data.joinToString("\n"))
                                    when (event) {
                                        "decisions_updated" -> publish(alerts.handleDecisions(payload.getJSONArray("decisions")))
                                        "ceo_message" -> publish(listOfNotNull(alerts.handleCeoMessage(payload)))
                                        "ceo_inbox_updated" -> publish(alerts.handleCeoInboxPayload(payload))
                                    }
                                }
                                event = ""
                                data.clear()
                            }
                        }
                    }
                }
            } catch (_: InterruptedException) {
                return@execute
            } catch (_: InvalidToken) {
                main.post { if (epoch == generation) {
                    unauthorized = true
                    notifications.notify(SERVICE_ID, serviceNotice("访问口令失效，点击重新设置"))
                } }
                return@execute
            } catch (_: IOException) {
                // Canceled, disconnected or timed out.
            } catch (_: JSONException) {
                // Resync from the server when a payload is incomplete.
            }
            main.post { if (epoch == generation) {
                val delays = longArrayOf(2000, 5000, 10000, 30000)
                main.postDelayed(retry, delays[minOf(attempt++, delays.lastIndex)])
            } }
        }
    }

    private class InvalidToken : IOException()
    private fun checked(response: Response): Response {
        if (response.code == 401) throw InvalidToken()
        if (!response.isSuccessful) throw IOException("HTTP " + response.code)
        return response
    }

    override fun onBind(intent: Intent?): IBinder? = null
    override fun onTimeout(startId: Int) { stopSelf() }
    override fun onTimeout(startId: Int, fgsType: Int) { stopSelf() }
    override fun onDestroy() {
        synchronized(alertState) { settings = null }
        connectivity.unregisterNetworkCallback(networkChanges)
        invalidateConnection()
        worker.shutdownNow()
        stopForeground(STOP_FOREGROUND_REMOVE)
        super.onDestroy()
    }
}
