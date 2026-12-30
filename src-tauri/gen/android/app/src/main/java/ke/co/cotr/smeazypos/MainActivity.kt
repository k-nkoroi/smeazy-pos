package ke.co.cotr.smeazypos

import android.graphics.Color
import android.os.Bundle
import android.view.View
import android.webkit.WebView
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat

class MainActivity : TauriActivity() {
  private var nfcBridge: SmeazyNfcBridge? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    val slate900 = Color.parseColor("#0F172A")
    enableEdgeToEdge(
      statusBarStyle = SystemBarStyle.dark(slate900),
      navigationBarStyle = SystemBarStyle.dark(slate900),
    )
    super.onCreate(savedInstanceState)

    // Ensure WebView never renders underneath Android's status bar, display cutout,
    // soft keyboard (IME), or 3-button / gesture navigation bar on Android 11–16+.
    WindowCompat.setDecorFitsSystemWindows(window, false)
    val controller = WindowInsetsControllerCompat(window, window.decorView)
    controller.isAppearanceLightStatusBars = false
    controller.isAppearanceLightNavigationBars = false

    val contentView = findViewById<View>(android.R.id.content)
    contentView.setBackgroundColor(slate900)
    ViewCompat.setOnApplyWindowInsetsListener(contentView) { view, windowInsets ->
      val bars = windowInsets.getInsets(
        WindowInsetsCompat.Type.systemBars()
          or WindowInsetsCompat.Type.displayCutout()
          or WindowInsetsCompat.Type.ime()
      )
      view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
      WindowInsetsCompat.CONSUMED
    }
    ViewCompat.requestApplyInsets(contentView)
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    val bridge = SmeazyNfcBridge(this, webView)
    nfcBridge = bridge
    webView.addJavascriptInterface(bridge, "SmeazyAndroidNfc")
  }

  override fun onPause() {
    nfcBridge?.onActivityPause()
    super.onPause()
  }

  override fun onResume() {
    super.onResume()
    nfcBridge?.onActivityResume()
  }
}
