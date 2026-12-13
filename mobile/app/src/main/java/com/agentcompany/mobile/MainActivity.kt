package com.agentcompany.mobile

import android.Manifest
import android.annotation.SuppressLint
import android.app.DownloadManager
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.Settings
import android.security.NetworkSecurityPolicy
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.*
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.widget.doAfterTextChanged
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONObject
import java.io.IOException

class MainActivity : AppCompatActivity() {
    companion object {
        @Volatile var isForeground = false
            private set
    }

    @Volatile private lateinit var config: AppConfig
    private lateinit var root: FrameLayout
    private lateinit var web: WebView
    private lateinit var panel: ScrollView
    private lateinit var status: TextView
    private lateinit var retry: Button
    private var dialog: AlertDialog? = null
    private val http = OkHttpClient.Builder().followRedirects(false).build()
    private var login: Call? = null
    private var generation = 0
    private var pageFailed = false
    private var clearHistory = false
    private var chatFragment: String? = null
    private var testAfterPermission = false
    private val permission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted && testAfterPermission) service(SseMonitorService.ACTION_TEST_NOTIFY)
        else if (!granted) toast("可在系统通知设置中允许弹窗")
        testAfterPermission = false
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        config = AppConfig.load(this)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }
        root = FrameLayout(this).apply { setBackgroundColor(Color.rgb(11, 14, 20)) }
        setContentView(root)
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val safe = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime() or WindowInsetsCompat.Type.displayCutout())
            view.setPadding(safe.left, safe.top, safe.right, safe.bottom)
            WindowInsetsCompat.CONSUMED
        }
        createBrowser()
        panel = ScrollView(this).apply { isFillViewport = true }
        val centered = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(dp(24), dp(24), dp(24), dp(24))
        }
        panel.addView(centered)
        root.addView(panel)
        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(22), dp(22), dp(22), dp(16))
            background = GradientDrawable().apply {
                setColor(Color.rgb(20, 26, 39))
                cornerRadius = dp(18).toFloat()
                setStroke(dp(1), Color.rgb(48, 57, 78))
            }
        }
        centered.addView(card, LinearLayout.LayoutParams(
            minOf(dp(420), resources.displayMetrics.widthPixels - dp(48)),
            LinearLayout.LayoutParams.WRAP_CONTENT
        ))
        card.addView(TextView(this).apply {
            text = getString(R.string.app_name)
            textSize = 25f
            setTypeface(typeface, Typeface.BOLD)
            setTextColor(Color.WHITE)
        })
        status = TextView(this).apply {
            setTextColor(Color.rgb(203, 213, 230))
            textSize = 16f
            setPadding(0, dp(12), 0, dp(16))
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        }
        card.addView(status)
        retry = Button(this).apply { setText(R.string.retry); setOnClickListener { connect() } }
        card.addView(retry)
        card.addView(Button(this).apply { setText(R.string.connection_settings); setOnClickListener { openSettings() } })
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (web.visibility == View.VISIBLE && web.canGoBack()) web.goBack() else moveTaskToBack(true)
            }
        })
        handleNotification(intent)
        connect()
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createBrowser() {
        web = WebView(this)
        root.addView(web, 0)
        web.setBackgroundColor(Color.rgb(11, 14, 20))
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            useWideViewPort = true
            loadWithOverviewMode = true
            builtInZoomControls = true
            displayZoomControls = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            allowFileAccess = false
            allowContentAccess = false
        }
        CookieManager.getInstance().setAcceptCookie(true)
        web.addJavascriptInterface(MobileBridge(), "agentMobile")
        web.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val url = request.url
                if (config.owns(url.toString())) return false
                if (request.isForMainFrame && request.hasGesture() && url.scheme in listOf("https", "http")) {
                    runCatching { startActivity(Intent(Intent.ACTION_VIEW, url)) }
                }
                return true
            }

            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                if (config.owns(request.url.toString())) return null
                return WebResourceResponse("text/plain", "UTF-8", 403, "Foreign origin", emptyMap(), null)
            }

            override fun onReceivedError(view: WebView, req: WebResourceRequest, error: WebResourceError) {
                if (req.isForMainFrame && config.owns(req.url.toString())) fail("无法连接服务器，请检查网络和地址")
            }

            override fun onReceivedHttpError(view: WebView, req: WebResourceRequest, res: WebResourceResponse) {
                if (req.isForMainFrame && config.owns(req.url.toString())) fail("服务器返回 HTTP " + res.statusCode)
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                generation++
                login?.cancel()
                fail("页面进程已退出，可重试加载")
                root.removeView(view)
                view.destroy()
                return true
            }

            override fun onPageFinished(view: WebView, url: String) {
                if (pageFailed || !config.owns(url)) return
                if (clearHistory) { view.clearHistory(); clearHistory = false }
                panel.visibility = View.GONE
                web.visibility = View.VISIBLE
                navigateToChat()
            }
        }
        web.setDownloadListener { url, _, _, _, _ ->
            val uri = Uri.parse(url)
            if (config.owns(url) && uri.path == "/api/mobile/apk") {
                val req = DownloadManager.Request(uri).setTitle("Agent Company Android APK")
                    .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                CookieManager.getInstance().getCookie(url)?.let { req.addRequestHeader("Cookie", it) }
                if (Build.VERSION.SDK_INT >= 29) req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, "agent-company-android.apk")
                else req.setDestinationInExternalFilesDir(this, Environment.DIRECTORY_DOWNLOADS, "agent-company-android.apk")
                runCatching { getSystemService(DownloadManager::class.java).enqueue(req) }
                    .onSuccess { toast("已开始下载 APK") }.onFailure { toast("无法启动下载") }
            }
        }
    }

    private fun dp(n: Int) = (n * resources.displayMetrics.density).toInt()
    private fun allowsAddress(address: String): Boolean {
        val uri = Uri.parse(address)
        return uri.scheme == "https" || uri.host?.let {
            NetworkSecurityPolicy.getInstance().isCleartextTrafficPermitted(it)
        } == true
    }

    private fun toast(message: String) = Toast.makeText(this, message, Toast.LENGTH_SHORT).show()
    private fun fail(message: String) {
        pageFailed = true
        web.visibility = View.GONE
        panel.visibility = View.VISIBLE
        status.text = message
        retry.visibility = if (config.serverUrl.isEmpty()) View.GONE else View.VISIBLE
    }

    private fun connect(clearCookies: Boolean = false) {
        val epoch = ++generation
        val cfg = config
        login?.cancel()
        if (web.parent == null) createBrowser()
        web.stopLoading()
        fail(if (cfg.serverUrl.isEmpty()) getString(R.string.connection_empty) else getString(R.string.connection_connecting))
        if (cfg.serverUrl.isEmpty()) return
        if (!allowsAddress(cfg.serverUrl)) {
            fail(getString(R.string.address_https_required))
            retry.visibility = View.GONE
            return
        }
        retry.visibility = View.GONE
        val cookies = CookieManager.getInstance()
        fun loadPage() {
            if (epoch != generation) return
            cookies.flush()
            pageFailed = false
            clearHistory = true
            web.loadUrl(cfg.serverUrl)
        }
        fun signIn() {
            if (epoch != generation) return
            val body = JSONObject().put("token", cfg.authToken).toString().toRequestBody("application/json".toMediaType())
            val call = http.newCall(Request.Builder().url(cfg.serverUrl + "/api/auth/login").post(body).build())
            login = call
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) = runOnUiThread {
                    if (epoch == generation) fail("登录连接失败，请检查网络后重试")
                }
                override fun onResponse(call: Call, response: Response) {
                    response.use {
                        val code = it.code
                        val cookie = it.headers("Set-Cookie").firstOrNull { value -> value.startsWith("agent_company_session=") }
                        runOnUiThread {
                            if (epoch != generation) return@runOnUiThread
                            when {
                                code == 401 -> fail("访问口令失效，请打开连接设置")
                                code !in 200..299 -> fail("登录失败，HTTP " + code)
                                cookie == null -> loadPage()
                                else -> cookies.setCookie(cfg.serverUrl, cookie) { saved ->
                                    if (epoch == generation) {
                                        if (saved) loadPage() else fail("无法保存登录会话，请重试")
                                    }
                                }
                            }
                        }
                    }
                }
            })
        }
        if (clearCookies) cookies.removeAllCookies { signIn() } else signIn()
    }

    private inner class MobileBridge {
        @JavascriptInterface fun getInfo(): String = JSONObject().put("appName", getString(R.string.app_name))
            .put("versionName", BuildConfig.VERSION_NAME).put("serverUrl", config.serverUrl)
            .put("notifyEnabled", config.notifyEnabled).toString()
        @JavascriptInterface fun openSettings() = runOnUiThread { if (isForeground) this@MainActivity.openSettings() }
        @JavascriptInterface fun testNotification() = runOnUiThread { if (isForeground) requestNotifications(true) }
        @JavascriptInterface fun reload() = runOnUiThread { if (isForeground) { monitor(true); connect() } }
    }

    private fun openSettings() {
        if (dialog?.isShowing == true) return
        val builder = AlertDialog.Builder(this, androidx.appcompat.R.style.Theme_AppCompat_Dialog_Alert)
        val ctx = builder.context
        val fields = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(22), dp(10), dp(22), 0)
        }
        fun field(label: String, type: Int): EditText {
            fields.addView(TextView(ctx).apply { text = label })
            return EditText(ctx).apply { inputType = type; isSingleLine = true; fields.addView(this) }
        }
        fields.addView(TextView(ctx).apply {
            setText(R.string.connection_help)
            setPadding(0, 0, 0, dp(12))
        })
        val url = field(getString(R.string.connection_address), InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI)
        url.hint = "https://company.example.com"
        url.setText(config.serverUrl)
        val token = field(getString(R.string.connection_token), InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD)
        token.setText(config.authToken)
        var tokenEdited = false
        token.doAfterTextChanged { tokenEdited = true }
        val enabled = androidx.appcompat.widget.SwitchCompat(ctx).apply { text = getString(R.string.notifications_switch); isChecked = config.notifyEnabled }
        fields.addView(enabled)
        fields.addView(Button(ctx).apply { text = getString(R.string.notifications_test); setOnClickListener { requestNotifications(true) } })
        val box = builder.setTitle(R.string.connection_settings).setView(ScrollView(ctx).apply { addView(fields) })
            .setNegativeButton("取消", null).setPositiveButton("保存并连接", null).create()
        dialog = box
        box.setOnDismissListener { dialog = null }
        box.show()
        box.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
            val address = AppConfig.normalizeUrl(url.text.toString())
            if (address == null || !allowsAddress(address)) {
                url.error = getString(R.string.address_https_required)
                return@setOnClickListener
            }
            val secret = if (config.owns(address) || tokenEdited) token.text.toString().trim() else ""
            val next = AppConfig(address, secret, enabled.isChecked)
            val changed = next.serverUrl != config.serverUrl || next.authToken != config.authToken
            config = next
            config.save(this)
            box.dismiss()
            monitor(true)
            if (config.notifyEnabled) requestNotifications(false)
            connect(clearCookies = changed)
        }
    }

    private fun service(action: String?) {
        ContextCompat.startForegroundService(this, Intent(this, SseMonitorService::class.java).setAction(action))
    }

    private fun monitor(reconnect: Boolean = false) {
        if (config.notifyEnabled && config.serverUrl.isNotEmpty() && allowsAddress(config.serverUrl)) service(if (reconnect) SseMonitorService.ACTION_RECONNECT else null)
        else stopService(Intent(this, SseMonitorService::class.java))
    }

    private fun requestNotifications(test: Boolean) {
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            val prefs = getSharedPreferences("connection", MODE_PRIVATE)
            if (prefs.getBoolean("askedNotifications", false) && !shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS)) {
                if (test) startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName))
                return
            }
            if (!test && prefs.getBoolean("askedNotifications", false)) return
            prefs.edit().putBoolean("askedNotifications", true).apply()
            testAfterPermission = test
            permission.launch(Manifest.permission.POST_NOTIFICATIONS)
        } else if (test) service(SseMonitorService.ACTION_TEST_NOTIFY)
    }

    override fun onResume() {
        super.onResume()
        isForeground = true
        monitor()
        if (config.serverUrl.isNotEmpty() && config.notifyEnabled && dialog == null) requestNotifications(false)
    }
    override fun onPause() { isForeground = false; super.onPause() }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleNotification(intent)
    }
    private fun handleNotification(intent: Intent) {
        if (intent.action != SseMonitorService.ACTION_CHAT) return
        if (intent.getBooleanExtra(SseMonitorService.EXTRA_SETTINGS, false)) openSettings()
        else {
            chatFragment = "mobileChat=" + Uri.encode(intent.getStringExtra(SseMonitorService.EXTRA_DECISION_ID).orEmpty())
            navigateToChat()
        }
        intent.action = null
    }
    private fun navigateToChat() {
        val fragment = chatFragment ?: return
        if (pageFailed || web.visibility != View.VISIBLE || !config.owns(web.url.orEmpty())) return
        chatFragment = null
        web.evaluateJavascript("location.hash = " + JSONObject.quote(fragment), null)
    }

    override fun onDestroy() {
        generation++
        login?.cancel()
        if (web.parent != null) {
            root.removeView(web)
            web.removeJavascriptInterface("agentMobile")
            web.destroy()
        }
        super.onDestroy()
    }
}
