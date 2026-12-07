# Methods the map page calls through window.FSTrackAndroid.
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}

# Python (Chaquopy) reaches Java and Kotlin through reflection.
-keep class com.chaquo.python.** { *; }
