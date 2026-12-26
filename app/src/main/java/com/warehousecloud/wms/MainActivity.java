package com.warehousecloud.wms;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.ContentValues;
import android.content.Context;
import android.content.DialogInterface;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Looper;
import android.provider.MediaStore;
import android.util.Base64;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.view.Window;
import android.webkit.CookieManager;
import android.webkit.DownloadListener;
import android.webkit.JavascriptInterface;
import android.webkit.JsPromptResult;
import android.webkit.JsResult;
import android.webkit.MimeTypeMap;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.Toast;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.net.URLDecoder;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

public class MainActivity extends Activity {

    // 部署前改成你自己的 HTTPS 站点域名；示例域名不可解析，避免开源默认包连接任何真实站点。
    private static final String TRUSTED_HOST = "wms.example.com";
    // v1.0.57：入口带上壳版本参数。即使旧版 WebView 之前按启发式缓存了旧 index，
    // 新 URL 也会绕过旧缓存重新取最新手机页面；仍保留 mobile=1 进入移动端。
    // 本次壳更新：透明系统栏 + 全屏 edge-to-edge，通过原生 inset 注入 Web CSS 安全区变量。
    private static final String START_URL = "https://" + TRUSTED_HOST + "/?mobile=1&v=1.0.57";
    private static final String HOST_SUFFIX = "example.com";
    private static final String BRIDGE = "WmsAndroid";
    private static final int REQ_FILE = 1001;
    private static final int MAX_BRIDGE_BYTES = 24 * 1024 * 1024;
    private static final int MAX_BRIDGE_BASE64_CHARS = ((MAX_BRIDGE_BYTES + 2) / 3) * 4;
    private static final int MAX_FILENAME_CHARS = 120;

    // 拦截页面内 <a download> 的 blob:/data: 下载：WebView 默认不处理这两类地址。
    private static final String DOWNLOAD_HOOK_JS =
        "(function(){" +
        "if(window.__wmsDlHook)return;window.__wmsDlHook=true;" +
        "document.addEventListener('click',function(e){" +
        "var a=e.target&&e.target.closest?e.target.closest('a[download]'):null;" +
        "if(!a)return;var href=a.getAttribute('href')||'';" +
        "if(!/^(blob:|data:)/i.test(href))return;" +
        "e.preventDefault();e.stopPropagation();" +
        "var name=a.getAttribute('download')||('download-'+Date.now());" +
        // data: 直接解出 base64 交给原生桥：不经过 fetch(data:)，不会被线上 CSP connect-src 拦截。
        "if(/^data:/i.test(href)){" +
        "var di=href.indexOf(',');if(di<0)return;" +
        "var dm=href.substring(5,di);var dmime=dm.split(';')[0]||'application/octet-stream';" +
        "var dd=href.substring(di+1);" +
        "if(!/;base64/i.test(dm)){try{dd=btoa(unescape(encodeURIComponent(decodeURIComponent(dd))));}catch(_){return;}}" +
        "window.WmsAndroid.saveBase64(name,dmime,dd);return;}" +
        "fetch(href).then(function(r){return r.blob();}).then(function(b){" +
        "var fr=new FileReader();fr.onload=function(){var s=String(fr.result);" +
        "var i=s.indexOf(',');if(i<0)return;var meta=s.substring(5,i);" +
        "var mime=meta.split(';')[0]||b.type||'application/octet-stream';" +
        "window.WmsAndroid.saveBase64(name,mime,s.substring(i+1));};" +
        "fr.readAsDataURL(b);}).catch(function(){});" +
        "},true);" +
        "})()";

    // 页面每次切换主题时把深浅色告知原生，系统栏图标自动反色（浅底深图标 / 深底浅图标）。
    private static final String SYSTEM_BAR_HOOK_JS =
        "(function(){" +
        "var d=document.documentElement;if(!d)return;" +
        "var send=function(){try{var dark=(d.dataset.theme==='dark'||d.style.colorScheme==='dark');" +
        "if(window.WmsAndroid&&window.WmsAndroid.setSystemBarTheme){window.WmsAndroid.setSystemBarTheme(dark);}}catch(e){}};" +
        "send();" +
        "if(!window.__wmsSystemBarHook){window.__wmsSystemBarHook=true;" +
        "new MutationObserver(send).observe(d,{attributes:true,attributeFilter:['data-theme','style']});}" +
        "})()";

    private WebView webView;
    private FrameLayout root;
    private ValueCallback<Uri[]> fileCallback;
    private boolean showingError = false;
    private OnBackInvokedCallback backCallback;
    private PickingStore pickingStore;
    private int safeTopPx = -1;
    private int safeBottomPx = -1;

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        applyEdgeToEdge();
        // 拣货进度保存在应用私有目录；由原生层做 fsync + 原子替换，避免异常退出丢最后一次标记。
        pickingStore = new PickingStore(new File(getFilesDir(), "picking"));

        root = new FrameLayout(this);
        webView = new WebView(this);
        root.addView(webView, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);
        applySystemBarInsets();
        applySystemBarAppearance(false);
        registerBackCallback();

        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(true);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setMediaPlaybackRequiresUserGesture(true);
        if (Build.VERSION.SDK_INT >= 21) {
            s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        }

        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        if (Build.VERSION.SDK_INT >= 21) {
            cm.setAcceptThirdPartyCookies(webView, false);
        }

        webView.addJavascriptInterface(new Bridge(), BRIDGE);

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return handleUrl(request.getUrl());
            }

            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                if (url != null && url.startsWith("http")) showingError = false;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                if (url != null && url.startsWith("http")) {
                    view.evaluateJavascript(DOWNLOAD_HOOK_JS, null);
                    view.evaluateJavascript(SYSTEM_BAR_HOOK_JS, null);
                    pushSafeAreaToWeb();
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request != null && request.isForMainFrame() && !showingError) {
                    showingError = true;
                    showErrorPage();
                }
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (fileCallback != null) {
                    fileCallback.onReceiveValue(null);
                }
                fileCallback = callback;
                try {
                    Intent intent = params.createIntent();
                    startActivityForResult(Intent.createChooser(intent, "选择文件"), REQ_FILE);
                } catch (Exception e) {
                    fileCallback = null;
                    return false;
                }
                return true;
            }

            @Override
            public boolean onJsAlert(WebView view, String url, String message, final JsResult result) {
                new AlertDialog.Builder(MainActivity.this)
                    .setMessage(message)
                    .setPositiveButton("确定", new DialogInterface.OnClickListener() {
                        @Override public void onClick(DialogInterface d, int w) { result.confirm(); }
                    })
                    .setOnCancelListener(new DialogInterface.OnCancelListener() {
                        @Override public void onCancel(DialogInterface d) { result.cancel(); }
                    })
                    .show();
                return true;
            }

            @Override
            public boolean onJsConfirm(WebView view, String url, String message, final JsResult result) {
                new AlertDialog.Builder(MainActivity.this)
                    .setMessage(message)
                    .setPositiveButton("确定", new DialogInterface.OnClickListener() {
                        @Override public void onClick(DialogInterface d, int w) { result.confirm(); }
                    })
                    .setNegativeButton("取消", new DialogInterface.OnClickListener() {
                        @Override public void onClick(DialogInterface d, int w) { result.cancel(); }
                    })
                    .setOnCancelListener(new DialogInterface.OnCancelListener() {
                        @Override public void onCancel(DialogInterface d) { result.cancel(); }
                    })
                    .show();
                return true;
            }

            @Override
            public boolean onJsPrompt(WebView view, String url, String message, String defaultValue,
                                      final JsPromptResult result) {
                final EditText input = new EditText(MainActivity.this);
                if (defaultValue != null) input.setText(defaultValue);
                new AlertDialog.Builder(MainActivity.this)
                    .setMessage(message)
                    .setView(input)
                    .setPositiveButton("确定", new DialogInterface.OnClickListener() {
                        @Override public void onClick(DialogInterface d, int w) { result.confirm(input.getText().toString()); }
                    })
                    .setNegativeButton("取消", new DialogInterface.OnClickListener() {
                        @Override public void onClick(DialogInterface d, int w) { result.cancel(); }
                    })
                    .setOnCancelListener(new DialogInterface.OnCancelListener() {
                        @Override public void onCancel(DialogInterface d) { result.cancel(); }
                    })
                    .show();
                return true;
            }
        });

        webView.setDownloadListener(new DownloadListener() {
            @Override
            public void onDownloadStart(String url, String userAgent, String contentDisposition,
                                        String mimeType, long contentLength) {
                handleDownload(url, userAgent, contentDisposition, mimeType);
            }
        });

        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState);
        } else {
            webView.loadUrl(START_URL);
        }
    }

    private void applySystemBarInsets() {
        root.setOnApplyWindowInsetsListener(new View.OnApplyWindowInsetsListener() {
            @Override
            public WindowInsets onApplyWindowInsets(View v, WindowInsets insets) {
                if (Build.VERSION.SDK_INT >= 30) {
                    Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                    Insets ime = insets.getInsets(WindowInsets.Type.ime());
                    // 系统栏区域由 WebView 绘制；仅在软键盘弹出时缩小根容器，避免输入框被键盘遮挡。
                    v.setPadding(0, 0, 0, ime.bottom);
                    updateSafeInsets(bars.top, bars.bottom);
                    return WindowInsets.CONSUMED;
                } else {
                    v.setPadding(0, 0, 0, 0);
                    updateSafeInsets(insets.getSystemWindowInsetTop(), insets.getStableInsetBottom());
                    return insets.consumeSystemWindowInsets();
                }
            }
        });
    }

    /** 透明状态栏 / 导航栏，并让 WebView 全屏绘制到系统栏与手势条后面。 */
    private void applyEdgeToEdge() {
        Window window = getWindow();
        window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
        window.clearFlags(WindowManager.LayoutParams.FLAG_TRANSLUCENT_STATUS
            | WindowManager.LayoutParams.FLAG_TRANSLUCENT_NAVIGATION);
        window.setStatusBarColor(Color.TRANSPARENT);
        window.setNavigationBarColor(Color.TRANSPARENT);
        if (Build.VERSION.SDK_INT >= 28) {
            window.setNavigationBarDividerColor(Color.TRANSPARENT);
        }
        if (Build.VERSION.SDK_INT >= 29) {
            window.setStatusBarContrastEnforced(false);
            window.setNavigationBarContrastEnforced(false);
        }
        if (Build.VERSION.SDK_INT >= 30) {
            window.setDecorFitsSystemWindows(false);
        } else {
            window.getDecorView().setSystemUiVisibility(
                View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                    | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
        }
    }

    /** darkBackground=true 用浅色图标，否则用深色图标；适配网页浅色 / 深色主题。 */
    private void applySystemBarAppearance(boolean darkBackground) {
        Window window = getWindow();
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController controller = window.getInsetsController();
            if (controller == null) return;
            int lightMask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
            controller.setSystemBarsAppearance(darkBackground ? 0 : lightMask, lightMask);
        } else if (Build.VERSION.SDK_INT >= 23) {
            View decor = window.getDecorView();
            int flags = decor.getSystemUiVisibility()
                | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN;
            if (Build.VERSION.SDK_INT >= 26) {
                flags |= View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION;
            }
            int lightFlags = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR
                | (Build.VERSION.SDK_INT >= 26 ? View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR : 0);
            if (darkBackground) flags &= ~lightFlags;
            else flags |= lightFlags;
            decor.setSystemUiVisibility(flags);
        }
    }

    private void updateSafeInsets(int topPx, int bottomPx) {
        if (topPx == safeTopPx && bottomPx == safeBottomPx) return;
        safeTopPx = topPx;
        safeBottomPx = bottomPx;
        pushSafeAreaToWeb();
    }

    /** 把原生系统栏 inset 换算成 CSS px 写入 :root，页面布局继续只认 --safe-top / --safe-bottom。 */
    private void pushSafeAreaToWeb() {
        WebView view = webView;
        if (view == null || safeTopPx < 0) return;
        float density = getResources().getDisplayMetrics().density;
        if (density <= 0f) density = 1f;
        String top = String.format(Locale.US, "%.2fpx", safeTopPx / density);
        String bottom = String.format(Locale.US, "%.2fpx", safeBottomPx / density);
        String js = "(function(){var d=document.documentElement;if(!d)return;"
            + "d.style.setProperty('--safe-top','" + top + "');"
            + "d.style.setProperty('--safe-bottom','" + bottom + "');})()";
        view.evaluateJavascript(js, null);
    }

    // targetSdk 36：Android 16 默认启用预测性返回，系统不再调用 onBackPressed()。
    // API 33+ 必须注册 OnBackInvokedCallback；旧系统继续走下面的 onBackPressed()。
    private void registerBackCallback() {
        if (Build.VERSION.SDK_INT < 33) return;
        backCallback = new OnBackInvokedCallback() {
            @Override public void onBackInvoked() { handleBack(); }
        };
        getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
            OnBackInvokedDispatcher.PRIORITY_DEFAULT, backCallback);
    }

    private void handleBack() {
        WebView view = webView;
        if (view != null && view.canGoBack()) view.goBack();
        else finish();
    }

    private boolean isInternalHost(Uri uri) {
        String host = uri.getHost();
        if (host == null) return false;
        host = host.toLowerCase(Locale.ROOT);
        return host.equals(HOST_SUFFIX) || host.endsWith("." + HOST_SUFFIX);
    }

    // JS Bridge 只接受主页面为正式 HTTPS 站点时发起的保存；子域、http、错误页、about:blank 一律拒绝。
    private boolean isTrustedExportOrigin() {
        WebView view = webView;
        if (view == null) return false;
        String raw = view.getUrl();
        if (raw == null || raw.isEmpty()) return false;
        Uri uri = Uri.parse(raw);
        if (!"https".equalsIgnoreCase(uri.getScheme())) return false;
        if (!TRUSTED_HOST.equalsIgnoreCase(uri.getHost())) return false;
        int port = uri.getPort();
        return port == -1 || port == 443;
    }

    /**
     * @JavascriptInterface 回调运行在 JavaBridge 线程；WebView.getUrl() 必须切回 UI 线程读取。
     * 原生拣货存储只接受正式 HTTPS 仓储页面的调用，避免任意 host / 错误页读写本机进度。
     */
    private boolean isTrustedBridgeOrigin() {
        if (Looper.myLooper() == Looper.getMainLooper()) return isTrustedExportOrigin();
        final AtomicBoolean trusted = new AtomicBoolean(false);
        final CountDownLatch latch = new CountDownLatch(1);
        runOnUiThread(new Runnable() {
            @Override public void run() {
                try {
                    trusted.set(isTrustedExportOrigin());
                } finally {
                    latch.countDown();
                }
            }
        });
        try {
            if (!latch.await(2, TimeUnit.SECONDS)) return false;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return false;
        }
        return trusted.get();
    }

    private boolean handleUrl(Uri uri) {
        if (uri == null) return false;
        String scheme = uri.getScheme();
        if ("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme)) {
            if (isInternalHost(uri)) return false;
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, uri));
            } catch (Exception ignored) {
            }
            return true;
        }
        if ("beian".equalsIgnoreCase(scheme) || "about".equalsIgnoreCase(scheme)) return false;
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri));
        } catch (Exception ignored) {
        }
        return true;
    }

    private void showErrorPage() {
        String html = "<!doctype html><html><head><meta charset=\"utf-8\">"
            + "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
            + "<style>body{font:15px/1.8 system-ui,sans-serif;color:#333;background:#FFFDFB;"
            + "padding:64px 24px;text-align:center}h3{font-size:18px;margin:0 0 8px}"
            + "p{color:#888;margin:0 0 24px}button{font-size:15px;padding:10px 28px;border:0;"
            + "border-radius:8px;background:#5e7a45;color:#fff}</style></head><body>"
            + "<h3>网络连接失败</h3><p>请检查网络后重试</p>"
            + "<button onclick=\"location.href='" + START_URL + "'\">重新加载</button>"
            + "</body></html>";
        webView.loadDataWithBaseURL(null, html, "text/html", "utf-8", null);
    }

    private static String sanitizeName(String name) {
        String n = (name == null ? "" : name).trim();
        // 路径分隔符、Windows 保留字符及全部控制字符统一替换；去掉前导点，避免隐藏文件或 "."/".."。
        n = n.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_");
        while (n.startsWith(".")) n = n.substring(1);
        if (n.length() == 0) n = "download";
        if (n.length() > MAX_FILENAME_CHARS) {
            int dot = n.lastIndexOf('.');
            String ext = (dot > 0 && n.length() - dot <= 16) ? n.substring(dot) : "";
            int baseLen = Math.max(1, MAX_FILENAME_CHARS - ext.length());
            n = n.substring(0, baseLen) + ext;
        }
        return n;
    }

    // 页面传入的 MIME 不可信：仅放行仓储系统实际导出所需的类型（以及无扩展名二进制兜底）。
    private static String normalizeAllowedMime(String mime) {
        if (mime == null) return "application/octet-stream";
        String type = mime.trim().toLowerCase(Locale.ROOT);
        int semi = type.indexOf(';');
        if (semi >= 0) type = type.substring(0, semi).trim();
        if (type.isEmpty()) return "application/octet-stream";
        if (type.equals("image/png") || type.equals("image/jpeg") || type.equals("image/jpg")
            || type.equals("image/gif") || type.equals("image/webp") || type.equals("image/bmp")) {
            return type;
        }
        if (type.equals("application/pdf") || type.equals("application/json")
            || type.equals("application/zip") || type.equals("application/x-zip-compressed")
            || type.equals("application/octet-stream") || type.equals("text/csv")
            || type.equals("application/csv") || type.equals("text/plain")
            || type.equals("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
            || type.equals("application/vnd.ms-excel")) {
            return type;
        }
        return null;
    }

    private String uniqueName(String name) {
        String stamp = new SimpleDateFormat("yyyyMMdd-HHmmss", Locale.ROOT).format(new Date());
        int dot = name.lastIndexOf('.');
        if (dot > 0 && dot < name.length() - 1) {
            return name.substring(0, dot) + "-" + stamp + name.substring(dot);
        }
        return name + "-" + stamp;
    }

    private void handleDownload(String url, String userAgent, String contentDisposition, String mimeType) {
        if (url == null) return;
        if (url.startsWith("data:")) {
            try {
                int comma = url.indexOf(',');
                if (comma < 0) return;
                String meta = url.substring(5, comma);
                String mime = meta.split(";")[0];
                String data = url.substring(comma + 1);
                byte[] bytes;
                if (meta.contains(";base64")) {
                    bytes = Base64.decode(data, Base64.DEFAULT);
                } else {
                    bytes = URLDecoder.decode(data, "UTF-8").getBytes("UTF-8");
                }
                String name = nameFromContext(url, contentDisposition, mimeType, "download");
                saveBytes(name, mime, bytes);
            } catch (Exception e) {
                toast("下载失败");
            }
            return;
        }
        if (url.startsWith("blob:")) {
            String js = "(function(){fetch('" + url.replace("'", "\\'") + "').then(function(r){return r.blob();})"
                + ".then(function(b){var fr=new FileReader();fr.onload=function(){var s=String(fr.result);"
                + "var i=s.indexOf(',');if(i<0)return;var meta=s.substring(5,i);"
                + "var mime=meta.split(';')[0]||b.type||'application/octet-stream';"
                + "window.WmsAndroid.saveBase64(" + jsQuote(nameFromContext(url, contentDisposition, mimeType, "download")) + ",mime,s.substring(i+1));};"
                + "fr.readAsDataURL(b);}).catch(function(){});})()";
            webView.evaluateJavascript(js, null);
            return;
        }
        if (!URLUtil.isNetworkUrl(url)) return;
        try {
            String fileName = sanitizeName(unknownOrGuessName(url, contentDisposition, mimeType, null));
            DownloadManager.Request req = new DownloadManager.Request(Uri.parse(url));
            String cookie = CookieManager.getInstance().getCookie(url);
            if (cookie != null) req.addRequestHeader("Cookie", cookie);
            if (userAgent != null) req.addRequestHeader("User-Agent", userAgent);
            req.setMimeType(mimeType);
            req.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            if (Build.VERSION.SDK_INT >= 29) {
                req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName);
            } else {
                req.setDestinationInExternalFilesDir(this, Environment.DIRECTORY_DOWNLOADS, fileName);
            }
            DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
            if (dm != null) {
                dm.enqueue(req);
                toast("开始下载：" + fileName);
            }
        } catch (Exception e) {
            toast("下载失败");
        }
    }

    private static String jsQuote(String s) {
        return "'" + s.replace("\\", "\\\\").replace("'", "\\'") + "'";
    }

    private String nameFromContext(String url, String contentDisposition, String mimeType, String fallback) {
        if (url != null && URLUtil.isNetworkUrl(url)) {
            return unknownOrGuessName(url, contentDisposition, mimeType, fallback);
        }
        if (contentDisposition != null && contentDisposition.length() > 0) {
            String n = URLUtil.guessFileName("http://local/", contentDisposition, mimeType);
            if (n != null && n.trim().length() > 0) return sanitizeName(n);
        }
        String ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mimeType);
        String base = (fallback == null || fallback.length() == 0) ? "download" : fallback;
        return sanitizeName(base + (ext != null ? "." + ext : ""));
    }

    private String unknownOrGuessName(String url, String contentDisposition, String mimeType, String fallback) {
        String name = URLUtil.guessFileName(url, contentDisposition, mimeType);
        if (name == null || name.trim().length() == 0) name = fallback;
        if (name == null || name.trim().length() == 0) {
            String ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mimeType);
            name = "download" + (ext != null ? "." + ext : "");
        }
        return sanitizeName(name);
    }

    private void toast(final String msg) {
        runOnUiThread(new Runnable() {
            @Override public void run() {
                Toast.makeText(MainActivity.this, msg, Toast.LENGTH_SHORT).show();
            }
        });
    }

    private void saveBytes(String rawName, String mime, byte[] bytes) {
        String type = normalizeAllowedMime(mime);
        if (type == null) {
            toast("不支持保存该类型的文件");
            return;
        }
        String name = sanitizeName(uniqueName(sanitizeName(rawName)));
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                boolean image = type.startsWith("image/");
                ContentValues values = new ContentValues();
                values.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
                values.put(MediaStore.MediaColumns.MIME_TYPE, type);
                if (image) {
                    values.put(MediaStore.MediaColumns.RELATIVE_PATH,
                        Environment.DIRECTORY_PICTURES + "/仓储系统");
                    Uri uri = getContentResolver().insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values);
                    if (uri == null) throw new IllegalStateException("insert failed");
                    OutputStream os = getContentResolver().openOutputStream(uri);
                    if (os == null) throw new IllegalStateException("open failed");
                    try { os.write(bytes); } finally { os.close(); }
                    toast("已保存到相册/图片：仓储系统");
                } else {
                    values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                    Uri uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                    if (uri == null) throw new IllegalStateException("insert failed");
                    OutputStream os = getContentResolver().openOutputStream(uri);
                    if (os == null) throw new IllegalStateException("open failed");
                    try { os.write(bytes); } finally { os.close(); }
                    toast("已保存到下载目录：" + name);
                }
            } else {
                File dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                if (dir == null) dir = getFilesDir();
                if (!dir.exists()) dir.mkdirs();
                File out = new File(dir, name);
                FileOutputStream fos = new FileOutputStream(out);
                try { fos.write(bytes); } finally { fos.close(); }
                toast("已保存：" + out.getAbsolutePath());
            }
        } catch (Exception e) {
            toast("保存失败");
        }
    }

    private class Bridge {
        @JavascriptInterface
        public void setSystemBarTheme(final boolean darkBackground) {
            if (!isTrustedBridgeOrigin()) return;
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    applySystemBarAppearance(darkBackground);
                }
            });
        }

        @JavascriptInterface
        public String pickingLoad() {
            if (!isTrustedBridgeOrigin() || pickingStore == null) return "";
            try {
                return pickingStore.load();
            } catch (Exception e) {
                return "";
            }
        }

        @JavascriptInterface
        public boolean pickingSave(final String json) {
            if (json == null || json.isEmpty() || !isTrustedBridgeOrigin() || pickingStore == null) {
                return false;
            }
            try {
                return pickingStore.save(json);
            } catch (Exception e) {
                return false;
            }
        }

        @JavascriptInterface
        public void saveBase64(final String name, final String mime, final String base64) {
            final String type = normalizeAllowedMime(mime);
            if (type == null) {
                toast("不支持保存该类型的文件");
                return;
            }
            if (base64 == null || base64.isEmpty()) {
                toast("保存失败：文件为空");
                return;
            }
            // Base64 解码前先按编码长度拦截，避免超大字符串在 Java 堆里解码时直接 OOM。
            if (base64.length() > MAX_BRIDGE_BASE64_CHARS) {
                toast("文件超过 24 MB 上限，保存已取消");
                return;
            }
            // @JavascriptInterface 回调在 JavaBridge 线程，取 WebView URL 必须切回 UI 线程。
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    if (!isTrustedExportOrigin()) {
                        toast("保存已拦截：当前页面不是受信任的仓储系统页面");
                        return;
                    }
                    final byte[] bytes;
                    try {
                        bytes = Base64.decode(base64, Base64.DEFAULT);
                    } catch (Exception e) {
                        toast("保存失败");
                        return;
                    }
                    if (bytes.length == 0) {
                        toast("保存失败：文件为空");
                        return;
                    }
                    if (bytes.length > MAX_BRIDGE_BYTES) {
                        toast("文件超过 24 MB 上限，保存已取消");
                        return;
                    }
                    saveBytes(name, type, bytes);
                }
            });
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_FILE) {
            if (fileCallback != null) {
                Uri[] result = WebChromeClient.FileChooserParams.parseResult(resultCode, data);
                fileCallback.onReceiveValue(result);
                fileCallback = null;
            }
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (webView != null) webView.saveState(outState);
    }

    @Override
    protected void onPause() {
        super.onPause();
        CookieManager.getInstance().flush();
        if (webView != null) webView.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) webView.onResume();
    }

    @Override
    protected void onDestroy() {
        if (Build.VERSION.SDK_INT >= 33 && backCallback != null) {
            try {
                getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(backCallback);
            } catch (Exception ignored) {
            }
            backCallback = null;
        }
        if (webView != null) {
            webView.setWebChromeClient(null);
            webView.setWebViewClient(null);
            webView.loadUrl("about:blank");
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    @Override
    public void onBackPressed() {
        handleBack();
    }
}
