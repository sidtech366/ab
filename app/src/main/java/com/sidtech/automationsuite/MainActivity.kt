package com.sidtech.automationsuite

import android.annotation.SuppressLint
import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.SystemClock
import android.view.View
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import android.graphics.Bitmap
import android.os.Bundle
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.EditText
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity

class MainActivity : AppCompatActivity() {

    companion object {
        const val DEMO_URL = "file:///android_asset/demo.html"
        private const val PREFS = "suite_prefs"
        private const val KEY_URL = "last_url"
    }

    private lateinit var webView: WebView
    private lateinit var txtUrl: TextView
    private var overlayCss = ""
    private var overlayJs = ""

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        webView = findViewById(R.id.webView)
        txtUrl = findViewById(R.id.txtUrl)

        overlayCss = readAsset("overlay.css")
        overlayJs = readAsset("overlay.js")

        with(webView.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            allowFileAccess = true
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            loadWithOverviewMode = true
            useWideViewPort = true
            userAgentString = userAgentString.replace("; wv", "")
        }
        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true)

        webView.addJavascriptInterface(Bridge(), "AndroidSuite")
        webView.webChromeClient = WebChromeClient()
        webView.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                txtUrl.text = "● ${shortUrl(url)}"
            }

            override fun onPageFinished(view: WebView, url: String?) {
                injectOverlay()
            }

            // SPA route changes (pushState / hash) don't fire onPageFinished every time.
            override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
                txtUrl.text = "● ${shortUrl(url)}"
                injectOverlay()
            }
        }

        findViewById<TextView>(R.id.btnBack).setOnClickListener { goBack() }
        findViewById<TextView>(R.id.btnReload).setOnClickListener { webView.reload() }
        findViewById<TextView>(R.id.btnUrl).setOnClickListener { showUrlDialog() }
        findViewById<TextView>(R.id.btnPanel).setOnClickListener {
            webView.evaluateJavascript("window.ASOverlay && window.ASOverlay.togglePanel();", null)
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() = goBack()
        })

        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState)
        } else {
            webView.loadUrl(prefs().getString(KEY_URL, DEMO_URL) ?: DEMO_URL)
        }

        // Auto-update: ask for notification permission (Android 13+), schedule background checks, check now.
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
        }
        UpdateManager.schedule(this)
        UpdateManager.checkOnLaunch(this, intent.getBooleanExtra(UpdateManager.EXTRA_DO_UPDATE, false))
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (intent.getBooleanExtra(UpdateManager.EXTRA_DO_UPDATE, false)) {
            UpdateManager.checkOnLaunch(this, true)
        }
    }

    /* ---------------- fingerprint / device-credential lock ---------------- */
    private var unlocked = false
    private var prompting = false
    private var stopTime = 0L
    private val LOCK_AFTER_MS = 15_000L

    private val authenticators =
        BiometricManager.Authenticators.BIOMETRIC_WEAK or BiometricManager.Authenticators.DEVICE_CREDENTIAL

    override fun onStop() {
        super.onStop()
        stopTime = SystemClock.elapsedRealtime()
    }

    override fun onResume() {
        super.onResume()
        val content = findViewById<View>(android.R.id.content)
        val canLock = BiometricManager.from(this).canAuthenticate(authenticators) ==
            BiometricManager.BIOMETRIC_SUCCESS
        if (!canLock) { content.visibility = View.VISIBLE; unlocked = true }   // no lock set on phone
        else {
            if (unlocked && stopTime > 0 && SystemClock.elapsedRealtime() - stopTime > LOCK_AFTER_MS) unlocked = false
            if (!unlocked) { content.visibility = View.INVISIBLE; authenticate(content) }
            else content.visibility = View.VISIBLE
        }
        UpdateManager.resumePendingInstall(this)
    }

    private fun authenticate(content: View) {
        if (prompting) return
        prompting = true
        val prompt = BiometricPrompt(this, ContextCompat.getMainExecutor(this),
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    prompting = false; unlocked = true; content.visibility = View.VISIBLE
                }
                override fun onAuthenticationError(code: Int, msg: CharSequence) {
                    prompting = false; finish()
                }
            })
        prompt.authenticate(BiometricPrompt.PromptInfo.Builder()
            .setTitle("Automation Suite")
            .setSubtitle("फ़िंगरप्रिंट या स्क्रीन लॉक से खोलें")
            .setAllowedAuthenticators(authenticators)
            .build())
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        webView.saveState(outState)
    }

    private fun goBack() {
        if (webView.canGoBack()) webView.goBack() else finish()
    }

    /** Injects CSS + JS. overlay.js guards itself, so repeated calls never duplicate the UI. */
    private fun injectOverlay() {
        val css = org.json.JSONObject.quote(overlayCss)
        val script = """
            (function(){
              if (!document.getElementById('as-overlay-style')) {
                var s = document.createElement('style');
                s.id = 'as-overlay-style';
                s.textContent = $css;
                (document.head || document.documentElement).appendChild(s);
              }
            })();
            $overlayJs
        """.trimIndent()
        webView.evaluateJavascript(script, null)
    }

    private fun showUrlDialog() {
        val input = EditText(this).apply {
            setText(webView.url ?: "")
            hint = "https://… या file:///android_asset/demo.html"
            setSingleLine()
        }
        AlertDialog.Builder(this)
            .setTitle("URL बदलें")
            .setView(input)
            .setPositiveButton("Open") { _, _ ->
                var url = input.text.toString().trim()
                if (url.isEmpty()) return@setPositiveButton
                if (!url.contains("://")) url = "https://$url"
                prefs().edit().putString(KEY_URL, url).apply()
                webView.loadUrl(url)
            }
            .setNeutralButton("Built-in Demo") { _, _ ->
                prefs().edit().putString(KEY_URL, DEMO_URL).apply()
                webView.loadUrl(DEMO_URL)
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun prefs() = getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    private fun readAsset(name: String): String =
        try { assets.open(name).bufferedReader().use { it.readText() } } catch (e: Exception) { "" }

    private fun shortUrl(url: String?): String =
        (url ?: "").removePrefix("https://").removePrefix("http://")
            .replace("file:///android_asset/", "asset/").take(40)

    /** Small bridge the overlay can call: window.AndroidSuite.* */
    inner class Bridge {
        @JavascriptInterface
        fun setKeepScreenOn(on: Boolean) = runOnUiThread {
            if (on) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }

        @JavascriptInterface
        fun toast(msg: String) = runOnUiThread {
            Toast.makeText(this@MainActivity, msg, Toast.LENGTH_SHORT).show()
        }
    }
}
