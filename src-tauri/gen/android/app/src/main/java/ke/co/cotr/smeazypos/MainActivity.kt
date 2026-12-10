package ke.co.cotr.smeazypos

import android.os.Bundle
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  private var nfcBridge: SmeazyNfcBridge? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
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
