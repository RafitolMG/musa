package com.rafitol.ytdownloader;

import android.app.Activity;
import android.content.pm.ActivityInfo;
import android.view.Window;

import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Full screen for the video player. The WebView can't do it itself: Capacitor's
 * chrome client drops element full screen as soon as it is asked for. The page
 * fills the window with the video, and this hides the system bars and turns the
 * screen sideways for a landscape video.
 */
@CapacitorPlugin(name = "VideoScreen")
public class VideoScreenPlugin extends Plugin {

    @PluginMethod
    public void enter(PluginCall call) {
        boolean landscape = call.getBoolean("landscape", true);
        Activity activity = getActivity();
        activity.runOnUiThread(() -> {
            if (landscape) {
                activity.setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
            }
            Window window = activity.getWindow();
            WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(window, window.getDecorView());
            bars.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            bars.hide(WindowInsetsCompat.Type.systemBars());
            call.resolve();
        });
    }

    @PluginMethod
    public void exit(PluginCall call) {
        Activity activity = getActivity();
        activity.runOnUiThread(() -> {
            activity.setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
            Window window = activity.getWindow();
            WindowCompat.getInsetsController(window, window.getDecorView()).show(WindowInsetsCompat.Type.systemBars());
            call.resolve();
        });
    }
}
