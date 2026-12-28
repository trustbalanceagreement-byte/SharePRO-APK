package com.sharepro.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.DownloadManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.webkit.CookieManager
import android.webkit.DownloadListener
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStream
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private var pendingPermissionRequest: PermissionRequest? = null

    private data class ActiveDownload(
        val displayName: String,
        val stream: OutputStream,
        val mediaUri: Uri? = null,
        val legacyFile: File? = null
    )

    private val activeDownloads = ConcurrentHashMap<String, ActiveDownload>()

    private val fileChooserLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val callback = filePathCallback ?: return@registerForActivityResult
            filePathCallback = null

            val uris = mutableListOf<Uri>()
            if (result.resultCode == Activity.RESULT_OK && result.data != null) {
                val data = result.data!!
                val clipData = data.clipData
                if (clipData != null) {
                    for (i in 0 until clipData.itemCount) {
                        clipData.getItemAt(i).uri?.let { uris.add(it) }
                    }
                } else {
                    data.data?.let { uris.add(it) }
                }
            }
            callback.onReceiveValue(if (uris.isNotEmpty()) uris.toTypedArray() else null)
        }

    private val notificationPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { _ -> }

    private val cameraPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            val request = pendingPermissionRequest ?: return@registerForActivityResult
            pendingPermissionRequest = null
            if (granted) {
                request.grant(arrayOf(PermissionRequest.RESOURCE_VIDEO_CAPTURE))
            } else {
                request.deny()
            }
        }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        createNotificationChannel()
        ensureNotificationPermission()

        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = true
            isAppearanceLightNavigationBars = true
        }

        val root = FrameLayout(this).apply {
            setBackgroundColor(APP_BG_COLOR)
        }

        webView = WebView(this).apply {
            setBackgroundColor(APP_BG_COLOR)
            overScrollMode = WebView.OVER_SCROLL_NEVER
        }

        root.addView(
            webView,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
        )
        setContentView(root)

        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars: Insets = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }

        configureWebView()

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) {
                    webView.goBack()
                } else {
                    isEnabled = false
                    onBackPressedDispatcher.onBackPressed()
                }
            }
        })

        webView.loadUrl(APP_START_URL)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView() {
        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true)

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = true
            useWideViewPort = true
            loadWithOverviewMode = true
            builtInZoomControls = false
            displayZoomControls = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            cacheMode = WebSettings.LOAD_DEFAULT
        }

        webView.addJavascriptInterface(ShareProBridge(), "ShareProAndroid")

        webView.setDownloadListener(DownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
            if (url.startsWith("blob:") || url.startsWith("data:")) {
                // Handled by injected JS bridge for blob:/data: downloads
                return@DownloadListener
            }
            try {
                val request = DownloadManager.Request(Uri.parse(url)).apply {
                    setMimeType(mimeType)
                    addRequestHeader("User-Agent", userAgent)
                    val guessed = sanitizeFileName(URLUtil.guessFileName(url, contentDisposition, mimeType))
                    setTitle(guessed)
                    setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                    setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, guessed)
                }
                val dm = getSystemService(DOWNLOAD_SERVICE) as DownloadManager
                dm.enqueue(request)
                Toast.makeText(this, "Downloading to Downloads folder...", Toast.LENGTH_SHORT).show()
            } catch (_: Exception) {
                openExternally(Uri.parse(url))
            }
        })

        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest
            ): WebResourceResponse? {
                val uri = request.url
                if (uri.scheme == "https" && uri.host == APP_HOST) {
                    return serveLocalAsset(uri.path ?: "/")
                }
                return super.shouldInterceptRequest(view, request)
            }

            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest
            ): Boolean {
                val uri = request.url
                if (uri.scheme == "https" && uri.host == APP_HOST) {
                    return false
                }
                if (uri.scheme == "http" || uri.scheme == "https" || uri.scheme == "mailto") {
                    openExternally(uri)
                    return true
                }
                return false
            }

            override fun onPageFinished(view: WebView, url: String?) {
                super.onPageFinished(view, url)
                if (url != null && url.startsWith("https://$APP_HOST")) {
                    injectBlobDownloadBridge(view)
                }
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                this@MainActivity.filePathCallback?.onReceiveValue(null)
                this@MainActivity.filePathCallback = filePathCallback

                val allowMultiple = fileChooserParams?.mode == FileChooserParams.MODE_OPEN_MULTIPLE
                val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "*/*"
                    putExtra(Intent.EXTRA_ALLOW_MULTIPLE, allowMultiple)
                }

                return try {
                    fileChooserLauncher.launch(Intent.createChooser(intent, "Select files to share"))
                    true
                } catch (_: Exception) {
                    this@MainActivity.filePathCallback = null
                    false
                }
            }

            override fun onPermissionRequest(request: PermissionRequest?) {
                if (request == null) return
                val wantsCamera = request.resources.contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE)
                if (!wantsCamera) {
                    request.deny()
                    return
                }
                val granted = ContextCompat.checkSelfPermission(
                    this@MainActivity,
                    Manifest.permission.CAMERA
                ) == PackageManager.PERMISSION_GRANTED
                if (granted) {
                    runOnUiThread {
                        request.grant(arrayOf(PermissionRequest.RESOURCE_VIDEO_CAPTURE))
                    }
                } else {
                    runOnUiThread {
                        pendingPermissionRequest = request
                        cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
                    }
                }
            }
        }
    }

    private fun serveLocalAsset(rawPath: String): WebResourceResponse {
        val cleanPath = rawPath.trimStart('/').ifEmpty { "index.html" }
        val safePath = if (cleanPath.contains("..")) "index.html" else cleanPath
        val assetPath = "www/$safePath"

        return try {
            val stream = assets.open(assetPath)
            WebResourceResponse(guessMimeType(safePath), "UTF-8", stream)
        } catch (_: Exception) {
            if (!safePath.contains('.')) {
                try {
                    val indexStream = assets.open("www/index.html")
                    return WebResourceResponse("text/html", "UTF-8", indexStream)
                } catch (_: Exception) {
                    // Fall through to 404
                }
            }
            WebResourceResponse(
                "text/plain",
                "UTF-8",
                404,
                "Not Found",
                emptyMap(),
                "Asset not found".byteInputStream()
            )
        }
    }

    private fun guessMimeType(path: String): String {
        val ext = path.substringAfterLast('.', "").lowercase(Locale.US)
        return when (ext) {
            "html", "htm" -> "text/html"
            "js", "mjs", "cjs" -> "application/javascript"
            "css" -> "text/css"
            "json" -> "application/json"
            "webmanifest" -> "application/manifest+json"
            "svg" -> "image/svg+xml"
            "png" -> "image/png"
            "jpg", "jpeg" -> "image/jpeg"
            "webp" -> "image/webp"
            "gif" -> "image/gif"
            "ico" -> "image/x-icon"
            "woff2" -> "font/woff2"
            "woff" -> "font/woff"
            "ttf" -> "font/ttf"
            "wasm" -> "application/wasm"
            "txt" -> "text/plain"
            else -> "application/octet-stream"
        }
    }

    private fun injectBlobDownloadBridge(view: WebView) {
        val script = """
            (function() {
              if (window.__shareProAndroidBlobBridgeInstalled) return;
              window.__shareProAndroidBlobBridgeInstalled = true;
              const origClick = HTMLAnchorElement.prototype.click;
              HTMLAnchorElement.prototype.click = function() {
                try {
                  const href = this.getAttribute('href') || this.href || '';
                  const downloadName = this.getAttribute('download');
                  if (downloadName !== null && (href.startsWith('blob:') || href.startsWith('data:'))) {
                    const name = downloadName || 'sharepro-file';
                    fetch(href)
                      .then(r => r.blob())
                      .then(async (blob) => {
                        const mime = blob.type || 'application/octet-stream';
                        const id = window.ShareProAndroid.startDownload(name, mime);
                        if (!id) return;
                        const chunkSize = 256 * 1024;
                        for (let offset = 0; offset < blob.size; offset += chunkSize) {
                          const slice = blob.slice(offset, offset + chunkSize);
                          const buf = await slice.arrayBuffer();
                          const bytes = new Uint8Array(buf);
                          let binary = '';
                          const step = 0x8000;
                          for (let i = 0; i < bytes.length; i += step) {
                            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
                          }
                          const ok = window.ShareProAndroid.writeChunk(id, btoa(binary));
                          if (!ok) {
                            window.ShareProAndroid.cancelDownload(id);
                            return;
                          }
                        }
                        window.ShareProAndroid.finishDownload(id);
                      })
                      .catch(() => {});
                    return;
                  }
                } catch (e) {}
                return origClick.apply(this, arguments);
              };
            })();
        """.trimIndent()
        view.evaluateJavascript(script, null)
    }

    private fun openExternally(uri: Uri) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri))
        } catch (_: Exception) {
            // No handler installed
        }
    }

    private fun sanitizeFileName(raw: String): String {
        val cleaned = raw
            .replace(Regex("""[\\/:*?"<>|\u0000-\u001F]"""), "_")
            .trim()
            .trim('.')
        return cleaned.ifEmpty { "sharepro-file" }.take(120)
    }

    private inner class ShareProBridge {
        @JavascriptInterface
        fun startDownload(rawName: String, rawMime: String): String {
            val safeName = sanitizeFileName(rawName)
            val mime = rawMime.ifBlank { "application/octet-stream" }
            val id = UUID.randomUUID().toString()
            return try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    val values = ContentValues().apply {
                        put(MediaStore.Downloads.DISPLAY_NAME, safeName)
                        put(MediaStore.Downloads.MIME_TYPE, mime)
                        put(MediaStore.Downloads.IS_PENDING, 1)
                    }
                    val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                        ?: return ""
                    val stream = contentResolver.openOutputStream(uri) ?: return ""
                    activeDownloads[id] = ActiveDownload(safeName, stream, mediaUri = uri)
                } else {
                    @Suppress("DEPRECATION")
                    val dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
                    if (!dir.exists()) dir.mkdirs()
                    var outFile = File(dir, safeName)
                    if (outFile.exists()) {
                        val base = safeName.substringBeforeLast('.')
                        val ext = safeName.substringAfterLast('.', "")
                        val suffix = System.currentTimeMillis().toString().takeLast(5)
                        outFile = if (ext.isNotEmpty() && base != safeName) {
                            File(dir, "${base}_$suffix.$ext")
                        } else {
                            File(dir, "${safeName}_$suffix")
                        }
                    }
                    activeDownloads[id] = ActiveDownload(safeName, FileOutputStream(outFile), legacyFile = outFile)
                }
                id
            } catch (_: Exception) {
                ""
            }
        }

        @JavascriptInterface
        fun writeChunk(id: String, base64Data: String): Boolean {
            val item = activeDownloads[id] ?: return false
            return try {
                val bytes = Base64.decode(base64Data, Base64.DEFAULT)
                item.stream.write(bytes)
                true
            } catch (_: Exception) {
                false
            }
        }

        @JavascriptInterface
        fun finishDownload(id: String) {
            val item = activeDownloads.remove(id) ?: return
            try {
                item.stream.flush()
                item.stream.close()
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && item.mediaUri != null) {
                    val values = ContentValues().apply {
                        put(MediaStore.Downloads.IS_PENDING, 0)
                    }
                    contentResolver.update(item.mediaUri, values, null, null)
                }
                runOnUiThread {
                    Toast.makeText(
                        this@MainActivity,
                        "Saved to Downloads: ${item.displayName}",
                        Toast.LENGTH_LONG
                    ).show()
                }
            } catch (_: Exception) {
                cancelDownload(id)
            }
        }

        @JavascriptInterface
        fun cancelDownload(id: String) {
            val item = activeDownloads.remove(id) ?: return
            try {
                item.stream.close()
            } catch (_: Exception) {
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && item.mediaUri != null) {
                try {
                    contentResolver.delete(item.mediaUri, null, null)
                } catch (_: Exception) {
                }
            } else {
                item.legacyFile?.delete()
            }
        }

        @JavascriptInterface
        fun showNotification(rawTitle: String, rawBody: String) {
            val title = rawTitle.trim().ifEmpty { "SharePro" }.take(100)
            val body = rawBody.trim().ifEmpty { "You received a new item." }.take(240)
            postTransferNotification(title, body)
        }

        @JavascriptInterface
        fun hasNotificationPermission(): Boolean {
            return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                ContextCompat.checkSelfPermission(
                    this@MainActivity,
                    Manifest.permission.POST_NOTIFICATIONS
                ) == PackageManager.PERMISSION_GRANTED
            } else {
                NotificationManagerCompat.from(this@MainActivity).areNotificationsEnabled()
            }
        }

        @JavascriptInterface
        fun requestNotificationPermission() {
            runOnUiThread { ensureNotificationPermission() }
        }

        @JavascriptInterface
        fun startBackgroundTransfer(rawTitle: String, rawDetail: String) {
            val intent = Intent(this@MainActivity, TransferForegroundService::class.java).apply {
                action = TransferForegroundService.ACTION_START
                putExtra(TransferForegroundService.EXTRA_TITLE, rawTitle.trim().take(100))
                putExtra(TransferForegroundService.EXTRA_DETAIL, rawDetail.trim().take(200))
                putExtra(TransferForegroundService.EXTRA_PROGRESS, -1)
            }
            try {
                ContextCompat.startForegroundService(this@MainActivity, intent)
            } catch (_: Exception) {
                // Restricted background start on Android 12+
            }
        }

        @JavascriptInterface
        fun updateBackgroundTransfer(rawTitle: String, rawDetail: String, progressPercent: Int) {
            val clamped = progressPercent.coerceIn(0, 100)
            val intent = Intent(this@MainActivity, TransferForegroundService::class.java).apply {
                action = TransferForegroundService.ACTION_UPDATE
                putExtra(TransferForegroundService.EXTRA_TITLE, rawTitle.trim().take(100))
                putExtra(TransferForegroundService.EXTRA_DETAIL, rawDetail.trim().take(200))
                putExtra(TransferForegroundService.EXTRA_PROGRESS, clamped)
            }
            try {
                ContextCompat.startForegroundService(this@MainActivity, intent)
            } catch (_: Exception) {
                // Restricted background start on Android 12+
            }
        }

        @JavascriptInterface
        fun stopBackgroundTransfer() {
            try {
                stopService(Intent(this@MainActivity, TransferForegroundService::class.java))
            } catch (_: Exception) {
                // Ignore
            }
        }
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                NOTIFICATION_CHANNEL_ID,
                "SharePro Transfers",
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = "Alerts when files or copied text arrive on your device"
                enableVibration(true)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            }
            val nm = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
            nm.createNotificationChannel(channel)
        }
    }

    private fun ensureNotificationPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) {
                notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
    }

    private fun postTransferNotification(title: String, body: String) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) return
        }

        val tapIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val pendingIntent = PendingIntent.getActivity(this, 0, tapIntent, pendingFlags)

        val notification = NotificationCompat.Builder(this, NOTIFICATION_CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setDefaults(NotificationCompat.DEFAULT_ALL)
            .setAutoCancel(true)
            .setContentIntent(pendingIntent)
            .build()

        val notificationId = (System.currentTimeMillis() and 0x7FFFFFFF).toInt()
        try {
            NotificationManagerCompat.from(this).notify(notificationId, notification)
        } catch (_: SecurityException) {
            // Permission revoked at runtime
        }
    }

    override fun onResume() {
        super.onResume()
        if (::webView.isInitialized) {
            webView.onResume()
            webView.evaluateJavascript(
                "try{window.dispatchEvent(new Event('sharepro:resume'));}catch(e){}",
                null
            )
        }
    }

    override fun onDestroy() {
        for (id in activeDownloads.keys.toList()) {
            val item = activeDownloads.remove(id) ?: continue
            try {
                item.stream.close()
            } catch (_: Exception) {
            }
        }
        try {
            stopService(Intent(this, TransferForegroundService::class.java))
        } catch (_: Exception) {
        }
        pendingPermissionRequest?.deny()
        pendingPermissionRequest = null
        filePathCallback?.onReceiveValue(null)
        filePathCallback = null
        webView.destroy()
        super.onDestroy()
    }

    companion object {
        private const val APP_HOST = "appassets.androidplatform.net"
        private const val APP_START_URL = "https://$APP_HOST/index.html"
        private const val APP_BG_COLOR = 0xFFC1CAD2.toInt()
        private const val NOTIFICATION_CHANNEL_ID = "sharepro_transfers"
    }
}
