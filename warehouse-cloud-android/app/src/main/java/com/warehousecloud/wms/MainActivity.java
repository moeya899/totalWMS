package com.warehousecloud.wms;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.ContentValues;
import android.content.ContentResolver;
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
import android.util.Log;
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
import android.webkit.RenderProcessGoneDetail;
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

import org.json.JSONObject;

import java.io.File;
import java.io.OutputStream;
import java.net.URLDecoder;
import java.util.Date;
import java.util.Locale;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Pattern;

public class MainActivity extends Activity {

    // 生产地址不写进仓库：build.sh 在构建时从 WMS_TRUSTED_HOST/WMS_START_URL/WMS_HOST_SUFFIX 注入 BuildConfig。
    // 未传环境变量时仍回退到不可解析的开源示例 example.com，绝不默认连接任何真实站点。
    private static final String TRUSTED_HOST = BuildConfig.TRUSTED_HOST;
    // START_URL 由构建方注入（HTTPS 强制），入口带 mobile=1 与壳版本参数以绕过旧 WebView 启发式缓存。
    private static final String START_URL = BuildConfig.START_URL;
    private static final String HOST_SUFFIX = BuildConfig.HOST_SUFFIX;
    private static final String BRIDGE = "WmsAndroid";
    private static final int REQ_FILE = 1001;
    private static final int MAX_BRIDGE_BYTES = 24 * 1024 * 1024;
    private static final int MAX_BRIDGE_BASE64_CHARS = ((MAX_BRIDGE_BYTES + 2) / 3) * 4;
    private static final int MAX_PENDING_EXPORTS = 8;
    private static final Pattern CALLBACK_ID_PATTERN = Pattern.compile("[A-Za-z0-9_.:-]{1,128}");
    private static final String TAG = "WmsExport";

    // 拦截页面内 <a download> 的 blob:/data: 下载：WebView 默认不处理这两类地址。
    // 新桥 saveBase64Async 返回“是否入队”，最终落盘结果通过 window.__wmsNativeSaveResult(callbackId, result) 回传；
    // 任何 JS/原生失败都必须 report 给页面，不允许空 catch 吞掉。
    private static final String DOWNLOAD_HOOK_JS =
        "(function(){" +
        "if(window.__wmsDlHook)return;window.__wmsDlHook=true;" +
        "var seq=0;" +
        "function ensureReceiver(){" +
        "if(typeof window.__wmsNativeSaveResult==='function'&&window.__wmsNativeSaveResult.__wmsHandlesHook)return;" +
        "var receive=function(id,result){" +
        "var h=window.__wmsHookSaveHandlers;var fn=h&&h[id];if(typeof fn!=='function')return;" +
        "try{delete h[id];}catch(e){}" +
        "try{fn(result&&typeof result==='object'?result:{ok:false,message:'保存失败'});}catch(e){}" +
        "};" +
        "receive.__wmsHandlesHook=true;window.__wmsNativeSaveResult=receive;" +
        "}" +
        "function notify(detail){" +
        "try{" +
        "if(typeof window.__wmsNativeExportNotice==='function'){window.__wmsNativeExportNotice(detail);return;}" +
        "if(window.WmsAndroid&&typeof window.WmsAndroid.showToast==='function'){window.WmsAndroid.showToast(detail.message);return;}" +
        "window.dispatchEvent(new CustomEvent('wms-native-export-result',{detail:detail}));" +
        "}catch(e){}" +
        "}" +
        "function report(result){" +
        "var ok=!!(result&&result.ok===true);" +
        "var msg=result&&result.message?String(result.message):(ok?'保存成功':'保存失败');" +
        "notify({ok:ok,message:msg,name:result&&result.name?String(result.name):'',location:result&&result.location?String(result.location):''});" +
        "}" +
        "function save(name,mime,b64){" +
        "var bridge=window.WmsAndroid;ensureReceiver();" +
        "if(!bridge||typeof bridge.saveBase64Async!=='function'){report({ok:false,message:'当前 App 版本过旧，请更新后重试'});return;}" +
        "var id='wms-hook-'+(++seq)+'-'+Date.now();" +
        "var handlers=window.__wmsHookSaveHandlers||(window.__wmsHookSaveHandlers={});" +
        "handlers[id]=report;" +
        "var accepted=false;" +
        "try{accepted=bridge.saveBase64Async(name,mime,b64,id)===true;}catch(e){accepted=false;}" +
        "if(!accepted){try{delete handlers[id];}catch(e){}report({ok:false,message:'保存失败：App 未接受保存请求'});}" +
        "}" +
        "function saveBlobUrl(href,name){" +
        "fetch(href).then(function(r){if(!r.ok)throw new Error('fetch');return r.blob();}).then(function(b){" +
        "if(!b||!b.size)throw new Error('empty');" +
        "var fr=new FileReader();" +
        "fr.onerror=function(){report({ok:false,message:'保存失败：读取文件失败'});};" +
        "fr.onload=function(){" +
        "var s=String(fr.result||'');var i=s.indexOf(',');" +
        "if(i<0){report({ok:false,message:'保存失败：读取文件失败'});return;}" +
        "var meta=s.substring(5,i);var mime=meta.split(';')[0]||b.type||'application/octet-stream';" +
        "save(name,mime,s.substring(i+1));" +
        "};" +
        "fr.readAsDataURL(b);" +
        "}).catch(function(){report({ok:false,message:'保存失败：读取文件失败'});});" +
        "}" +
        "window.__wmsSaveBlobUrl=saveBlobUrl;" +
        "document.addEventListener('click',function(e){" +
        "var a=e.target&&e.target.closest?e.target.closest('a[download]'):null;" +
        "if(!a)return;var href=a.getAttribute('href')||'';" +
        "if(!/^(blob:|data:)/i.test(href))return;" +
        "e.preventDefault();e.stopPropagation();" +
        "var name=a.getAttribute('download')||('download-'+Date.now());" +
        // data: 直接解出 base64 交给原生桥：不经过 fetch(data:)，不会被线上 CSP connect-src 拦截。
        "if(/^data:/i.test(href)){" +
        "var di=href.indexOf(',');if(di<0){report({ok:false,message:'保存失败：文件为空'});return;}" +
        "var dm=href.substring(5,di);var dmime=dm.split(';')[0]||'application/octet-stream';" +
        "var dd=href.substring(di+1);" +
        "if(!/;base64/i.test(dm)){try{dd=btoa(unescape(encodeURIComponent(decodeURIComponent(dd))));}catch(_){report({ok:false,message:'保存失败：文件内容无法解析'});return;}}" +
        "save(name,dmime,dd);return;}" +
        "saveBlobUrl(href,name);" +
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
    // 所有导出解码/校验/写盘/清理都在这个单线程队列串行执行：主线程只负责 UI 与结果回执。
    private ExecutorService exportExecutor;
    private final AtomicInteger pendingExports = new AtomicInteger(0);

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        applyEdgeToEdge();
        // 拣货进度保存在应用私有目录；由原生层做 fsync + 原子替换，避免异常退出丢最后一次标记。
        pickingStore = new PickingStore(new File(getFilesDir(), "picking"));
        exportExecutor = Executors.newSingleThreadExecutor(new ThreadFactory() {
            @Override public Thread newThread(Runnable r) {
                return new Thread(r, "wms-export");
            }
        });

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
        // 只加载 HTTPS 业务页；上传走系统文件选择器，不依赖 WebView 直接读取 content:// 页面资源。
        s.setAllowContentAccess(false);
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
        // 发布包默认关闭；显式关闭，避免误开调试开关把页面脚本桥暴露给 adb/桌面调试。
        WebView.setWebContentsDebuggingEnabled(false);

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
                    try { getSharedPreferences("wms_runtime", MODE_PRIVATE).edit().putInt("renderer_restarts", 0).apply(); } catch (Exception ignored) {}
                    view.evaluateJavascript(DOWNLOAD_HOOK_JS, null);
                    view.evaluateJavascript(SYSTEM_BAR_HOOK_JS, null);
                    pushSafeAreaToWeb();
                }
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                // API 26+：必须返回 true 表示应用自行处理，否则框架可能直接杀掉整个进程。
                // 渲染进程已不可信：丢弃旧 WebView、移除 client，避免继续向已死实例投递导出回执。
                boolean crashed = detail != null && detail.didCrash();
                Log.w(TAG, "WebView renderer gone, crashed=" + crashed);
                if (view != null) {
                    try { view.setWebChromeClient(null); } catch (Exception ignored) {}
                    try { view.setWebViewClient(null); } catch (Exception ignored) {}
                    try { if (root != null) root.removeView(view); } catch (Exception ignored) {}
                    try { view.destroy(); } catch (Exception ignored) {}
                }
                if (webView == view) webView = null;
                if (isFinishing() || isDestroyed()) return true;
                // 60 秒内最多重建 3 次，避免确定性崩溃造成无限重启；超限则体面退出并让用户重开。
                try {
                    android.content.SharedPreferences sp = getSharedPreferences("wms_runtime", MODE_PRIVATE);
                    long now = System.currentTimeMillis();
                    long last = sp.getLong("renderer_restart_at", 0L);
                    int count = now - last < 60_000L ? sp.getInt("renderer_restarts", 0) + 1 : 1;
                    sp.edit().putLong("renderer_restart_at", now).putInt("renderer_restarts", count).apply();
                    if (count <= 3) recreate();
                    else finish();
                } catch (Exception e) {
                    Log.w(TAG, "recreate after renderer loss failed", e);
                    finish();
                }
                return true;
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

    private void handleDownload(String url, String userAgent, String contentDisposition, String mimeType) {
        if (url == null) return;
        if (url.startsWith("data:")) {
            try {
                int comma = url.indexOf(',');
                if (comma < 0) return;
                String meta = url.substring(5, comma);
                String mime = meta.split(";")[0];
                String data = url.substring(comma + 1);
                boolean base64Encoded = meta.toLowerCase(Locale.ROOT).contains(";base64");
                String name = nameFromContext(url, contentDisposition, mimeType, "download");
                // 解码与写盘都交给专用导出线程；这里在主线程只切分 data: URL 字符串。
                enqueueDataUrlSave(name, mime, base64Encoded, data);
            } catch (Exception e) {
                toast("下载失败");
            }
            return;
        }
        if (url.startsWith("blob:")) {
            String name = nameFromContext(url, contentDisposition, mimeType, "download");
            String js = DOWNLOAD_HOOK_JS + ";window.__wmsSaveBlobUrl&&window.__wmsSaveBlobUrl("
                + jsQuote(url) + "," + jsQuote(name) + ");";
            webView.evaluateJavascript(js, null);
            return;
        }
        if (!URLUtil.isNetworkUrl(url)) return;
        try {
            String fileName = ExportSupport.sanitizeName(unknownOrGuessName(url, contentDisposition, mimeType, null));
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
            if (n != null && n.trim().length() > 0) return ExportSupport.sanitizeName(n);
        }
        String ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mimeType);
        String base = (fallback == null || fallback.length() == 0) ? "download" : fallback;
        return ExportSupport.sanitizeName(base + (ext != null ? "." + ext : ""));
    }

    private String unknownOrGuessName(String url, String contentDisposition, String mimeType, String fallback) {
        String name = URLUtil.guessFileName(url, contentDisposition, mimeType);
        if (name == null || name.trim().length() == 0) name = fallback;
        if (name == null || name.trim().length() == 0) {
            String ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mimeType);
            name = "download" + (ext != null ? "." + ext : "");
        }
        return ExportSupport.sanitizeName(name);
    }

    private void toast(final String msg) {
        runOnUiThread(new Runnable() {
            @Override public void run() {
                Toast.makeText(MainActivity.this, msg, Toast.LENGTH_SHORT).show();
            }
        });
    }

    /** 一次导出尝试的最终结果；只有 ok=true 才允许页面显示“已保存/导出成功”。 */
    private static final class SaveOutcome {
        final boolean ok;
        final String code;
        final String message;
        final String name;
        final String location;
        final int bytes;

        private SaveOutcome(boolean ok, String code, String message, String name, String location, int bytes) {
            this.ok = ok;
            this.code = code;
            this.message = message;
            this.name = name;
            this.location = location;
            this.bytes = bytes;
        }

        static SaveOutcome success(String name, String location, String message, int bytes) {
            return new SaveOutcome(true, null, message, name, location, bytes);
        }

        static SaveOutcome failure(String code, String message) {
            return new SaveOutcome(false, code, message, null, null, 0);
        }
    }

    private static boolean isValidCallbackId(String callbackId) {
        return callbackId != null && CALLBACK_ID_PATTERN.matcher(callbackId).matches();
    }

    private boolean tryReserveExportSlot() {
        while (true) {
            int current = pendingExports.get();
            if (current >= MAX_PENDING_EXPORTS) return false;
            if (pendingExports.compareAndSet(current, current + 1)) return true;
        }
    }

    private boolean rejectExport(boolean reportToPage, String message) {
        // 新异步契约由页面 Promise 展示失败；只有无回执的旧壳/原生下载才弹 Toast，避免双重提示。
        if (!reportToPage) toast(message);
        return false;
    }

    /**
     * JavaBridge 线程入口：只做轻量校验并投递到单线程导出队列，绝不在主线程解码或写盘。
     * reportToPage=true 时通过 deliverSaveResult 异步回执；返回 false 表示同步拒绝（未入队、不会回调）。
     */
    private boolean enqueueBase64Save(final String name, final String mime, final String base64,
                                      final String callbackId, final boolean reportToPage) {
        if (!isTrustedBridgeOrigin()) {
            return rejectExport(reportToPage, "保存已拦截：当前页面不是受信任的 VIRTUOSA_ 页面");
        }
        if (reportToPage && !isValidCallbackId(callbackId)) {
            return rejectExport(true, "保存请求无效");
        }
        final String type = ExportSupport.normalizeAllowedMime(mime);
        if (type == null) {
            return rejectExport(reportToPage, "不支持保存该类型的文件");
        }
        if (base64 == null || base64.isEmpty()) {
            return rejectExport(reportToPage, "保存失败：文件为空");
        }
        // Base64 解码前先按编码长度拦截，避免超大字符串在解码时直接 OOM。
        if (base64.length() > MAX_BRIDGE_BASE64_CHARS) {
            return rejectExport(reportToPage, "文件超过 24 MB 上限，保存已取消");
        }
        final ExecutorService executor = exportExecutor;
        if (executor == null || executor.isShutdown()) {
            return rejectExport(reportToPage, "保存失败，请重试");
        }
        if (!tryReserveExportSlot()) {
            return rejectExport(reportToPage, "正在保存其他文件，请稍后重试");
        }
        try {
            executor.execute(new Runnable() {
                @Override public void run() {
                    SaveOutcome outcome;
                    try {
                        outcome = performBase64Save(name, type, base64);
                    } catch (Exception e) {
                        Log.w(TAG, "base64 export failed", e);
                        outcome = SaveOutcome.failure("SAVE_FAILED", "保存失败");
                    } finally {
                        pendingExports.decrementAndGet();
                    }
                    if (reportToPage) deliverSaveResult(callbackId, outcome);
                    else toast(outcome.message);
                }
            });
        } catch (RejectedExecutionException e) {
            pendingExports.decrementAndGet();
            return rejectExport(reportToPage, "保存失败，请重试");
        }
        return true;
    }

    /** 仅在专用导出线程执行：Base64 解码、大小校验、落盘。 */
    private SaveOutcome performBase64Save(String rawName, String type, String base64) {
        final byte[] bytes;
        try {
            bytes = Base64.decode(base64, Base64.DEFAULT);
        } catch (IllegalArgumentException e) {
            return SaveOutcome.failure("BAD_BASE64", "保存失败：文件内容无法解码");
        }
        if (bytes.length == 0) return SaveOutcome.failure("EMPTY", "保存失败：文件为空");
        if (bytes.length > MAX_BRIDGE_BYTES) return SaveOutcome.failure("TOO_LARGE", "文件超过 24 MB 上限，保存已取消");
        return saveBytesNow(rawName, type, bytes);
    }

    /** 旧版 DownloadListener data: 下载：同样在专用导出线程完成解码与写盘。 */
    private void enqueueDataUrlSave(final String rawName, final String mime, final boolean base64Encoded, final String payload) {
        final String type = ExportSupport.normalizeAllowedMime(mime);
        if (type == null) {
            toast("不支持保存该类型的文件");
            return;
        }
        if (payload == null || payload.isEmpty()) {
            toast("保存失败：文件为空");
            return;
        }
        if (base64Encoded && payload.length() > MAX_BRIDGE_BASE64_CHARS) {
            toast("文件超过 24 MB 上限，保存已取消");
            return;
        }
        final ExecutorService executor = exportExecutor;
        if (executor == null || executor.isShutdown() || !tryReserveExportSlot()) {
            toast("保存失败，请稍后重试");
            return;
        }
        try {
            executor.execute(new Runnable() {
                @Override public void run() {
                    SaveOutcome outcome;
                    try {
                        final byte[] bytes = base64Encoded
                            ? Base64.decode(payload, Base64.DEFAULT)
                            : URLDecoder.decode(payload, "UTF-8").getBytes("UTF-8");
                        if (bytes.length == 0) outcome = SaveOutcome.failure("EMPTY", "保存失败：文件为空");
                        else if (bytes.length > MAX_BRIDGE_BYTES) outcome = SaveOutcome.failure("TOO_LARGE", "文件超过 24 MB 上限，保存已取消");
                        else outcome = saveBytesNow(rawName, type, bytes);
                    } catch (Exception e) {
                        outcome = SaveOutcome.failure("DOWNLOAD_FAILED", "下载失败");
                    } finally {
                        pendingExports.decrementAndGet();
                    }
                    toast(outcome.message);
                }
            });
        } catch (RejectedExecutionException e) {
            pendingExports.decrementAndGet();
            toast("下载失败");
        }
    }

    /** 在专用导出线程执行落盘；返回结果只描述本次尝试，不抛到主线程。 */
    private SaveOutcome saveBytesNow(String rawName, String mime, byte[] bytes) {
        final String type = ExportSupport.normalizeAllowedMime(mime);
        if (type == null) return SaveOutcome.failure("UNSUPPORTED_MIME", "不支持保存该类型的文件");
        if (bytes == null || bytes.length == 0) return SaveOutcome.failure("EMPTY", "保存失败：文件为空");
        if (bytes.length > MAX_BRIDGE_BYTES) return SaveOutcome.failure("TOO_LARGE", "文件超过 24 MB 上限，保存已取消");
        final String name = ExportSupport.sanitizeName(
            ExportSupport.uniqueName(ExportSupport.sanitizeName(rawName), new Date()));
        final Context context = getApplicationContext();
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                final boolean image = type.startsWith("image/");
                final Uri collection = image
                    ? MediaStore.Images.Media.EXTERNAL_CONTENT_URI
                    : MediaStore.Downloads.EXTERNAL_CONTENT_URI;
                final String relativePath = image
                    ? Environment.DIRECTORY_PICTURES + "/VIRTUOSA_"
                    : Environment.DIRECTORY_DOWNLOADS;
                final MediaStoreTarget target = new MediaStoreTarget(
                    context.getContentResolver(), collection, relativePath, name, type);
                if (!ExportEngine.savePending(target, bytes)) {
                    Log.w(TAG, "MediaStore export failed and was rolled back: " + name);
                    return SaveOutcome.failure("SAVE_FAILED", "保存失败");
                }
                final String location = image ? "相册/图片：VIRTUOSA_" : "下载目录";
                final String message = image ? "已保存到相册/图片：VIRTUOSA_" : "已保存到下载目录：" + name;
                return SaveOutcome.success(name, location, message, bytes.length);
            }
            File dir = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
            if (dir == null) dir = context.getFilesDir();
            if (dir == null) return SaveOutcome.failure("NO_STORAGE", "保存失败：存储不可用");
            if (!dir.exists() && !dir.mkdirs() && !dir.isDirectory()) {
                return SaveOutcome.failure("NO_STORAGE", "保存失败：无法创建保存目录");
            }
            if (!dir.isDirectory()) return SaveOutcome.failure("NO_STORAGE", "保存失败：无法创建保存目录");
            final File out = ExportEngine.writeLegacyFile(dir, name, bytes);
            return SaveOutcome.success(out.getName(), out.getAbsolutePath(), "已保存：" + out.getAbsolutePath(), bytes.length);
        } catch (Exception e) {
            Log.w(TAG, "export save failed", e);
            return SaveOutcome.failure("SAVE_FAILED", "保存失败");
        }
    }

    /**
     * API 29+ MediaStore 适配器：插入时 IS_PENDING=1，完整写入并关闭后 publish 清 0；
     * delete 只作用于本次 insert 返回的 URI，绝不按文件名误删其他记录。
     */
    private static final class MediaStoreTarget implements ExportEngine.PendingMedia {
        private final ContentResolver resolver;
        private final Uri collection;
        private final String relativePath;
        private final String displayName;
        private final String mime;

        MediaStoreTarget(ContentResolver resolver, Uri collection, String relativePath, String displayName, String mime) {
            this.resolver = resolver;
            this.collection = collection;
            this.relativePath = relativePath;
            this.displayName = displayName;
            this.mime = mime;
        }

        @Override public Object insert() throws Exception {
            final ContentValues values = new ContentValues();
            values.put(MediaStore.MediaColumns.DISPLAY_NAME, displayName);
            values.put(MediaStore.MediaColumns.MIME_TYPE, mime);
            values.put(MediaStore.MediaColumns.RELATIVE_PATH, relativePath);
            values.put(MediaStore.MediaColumns.IS_PENDING, 1);
            return resolver.insert(collection, values);
        }

        @Override public OutputStream open(Object handle) throws Exception {
            return resolver.openOutputStream((Uri) handle, "w");
        }

        @Override public int publish(Object handle) throws Exception {
            final ContentValues done = new ContentValues();
            done.put(MediaStore.MediaColumns.IS_PENDING, 0);
            return resolver.update((Uri) handle, done, null, null);
        }

        @Override public void delete(Object handle) throws Exception {
            resolver.delete((Uri) handle, null, null);
        }
    }

    /** 把最终结果回传页面（主线程 evaluateJavascript）；回调 id 与 JSON 都做转义，且只投递给当前受信任页面。 */
    private void deliverSaveResult(final String callbackId, final SaveOutcome outcome) {
        if (callbackId == null || callbackId.isEmpty() || outcome == null) return;
        final String js;
        try {
            final JSONObject result = new JSONObject();
            result.put("ok", outcome.ok);
            if (outcome.ok) {
                result.put("name", outcome.name == null ? "" : outcome.name);
                result.put("location", outcome.location == null ? "" : outcome.location);
                result.put("message", outcome.message == null ? "" : outcome.message);
                result.put("bytes", outcome.bytes);
            } else {
                result.put("code", outcome.code == null ? "SAVE_FAILED" : outcome.code);
                result.put("message", outcome.message == null ? "保存失败" : outcome.message);
            }
            js = "(function(){try{var f=window.__wmsNativeSaveResult;"
                + "if(typeof f==='function'){f(" + JSONObject.quote(callbackId) + "," + result.toString() + ");}"
                + "}catch(e){}})()";
        } catch (Exception e) {
            Log.w(TAG, "serialize export result failed", e);
            return;
        }
        runOnUiThread(new Runnable() {
            @Override public void run() {
                final WebView view = webView;
                if (view == null || !isTrustedExportOrigin()) return;
                try {
                    view.evaluateJavascript(js, null);
                } catch (Exception e) {
                    Log.w(TAG, "deliver export result failed", e);
                }
            }
        });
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
        public boolean saveBase64Async(final String name, final String mime, final String base64, final String callbackId) {
            final boolean accepted = enqueueBase64Save(name, mime, base64, callbackId, true);
            return accepted;
        }

        /**
         * 旧版 Web 的兼容壳：仍是 void、不回执，但已改为走同一专用导出队列（不再在主线程解码/写盘）。
         * 新页面必须使用 saveBase64Async 并等待 __wmsNativeSaveResult 才能提示成功。
         */
        @JavascriptInterface
        public void saveBase64(final String name, final String mime, final String base64) {
            enqueueBase64Save(name, mime, base64, null, false);
        }

        /** 仅供无回执的旧页面 / 普通 <a download> 钩子展示原生结果，受信任来源才允许。 */
        @JavascriptInterface
        public void showToast(final String message) {
            if (message == null || message.isEmpty() || !isTrustedBridgeOrigin()) return;
            final String text = message.length() > 160 ? message.substring(0, 160) : message;
            toast(text);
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
        // 文件选择回调绑定当前 WebView/Activity，不能序列化进 Bundle。页面销毁时主动取消旧回调，
        // 避免旧控件永久等待；重建后的页面重新点上传即可发起新的选择（不尝试保存不可序列化的 ValueCallback）。
        if (fileCallback != null) {
            try { fileCallback.onReceiveValue(null); } catch (Exception ignored) {}
            fileCallback = null;
        }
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
        if (exportExecutor != null) {
            // 已提交的保存任务必须完整跑完（写入/关闭/清 IS_PENDING 或失败清理），不能中断后留下半成品。
            exportExecutor.shutdown();
            exportExecutor = null;
        }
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
