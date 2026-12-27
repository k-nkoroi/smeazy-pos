# ProGuard / R8 keep rules for SMEazy POS (Tauri 2 + Android NFC Bridge)
-keep class ke.co.cotr.smeazypos.** { *; }
-keep class app.tauri.** { *; }
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
-keepattributes SourceFile,LineNumberTable
