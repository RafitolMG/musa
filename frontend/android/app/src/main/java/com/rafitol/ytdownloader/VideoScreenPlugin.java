package com.rafitol.ytdownloader;

import android.app.Activity;
import android.app.AppOpsManager;
import android.app.PictureInPictureParams;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageManager;
import android.graphics.Rect;
import android.os.Build;
import android.os.Process;
import android.util.Log;
import android.util.Rational;
import android.view.Window;
import android.webkit.WebView;

import androidx.annotation.Nullable;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.lifecycle.Lifecycle;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * The video player's side of the app.
 *
 * Full screen: the WebView can't do it itself, as Capacitor's chrome client
 * drops element full screen as soon as it is asked for. The page fills the
 * window with the video, and this hides the system bars and turns the screen
 * sideways for a landscape video.
 *
 * Playing on: while a video plays, the WebView keeps its page shown
 * (PlayerWebView), so the video doesn't stop with the screen off, and the
 * activity goes into picture in picture when the user leaves it. The page
 * hears about picture in picture through the "pip" event, to show only the
 * video while it lasts.
 */
@CapacitorPlugin(name = "VideoScreen")
public class VideoScreenPlugin extends Plugin {
    private static final String TAG = "VideoScreen";
    /** The widest and tallest Android takes for picture in picture. */
    private static final float MAX_ASPECT = 2.39f;

    // Main thread.
    private boolean playing;
    private Rational aspect = new Rational(16, 9);
    @Nullable private Rect hint;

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

    /** Whether this phone, and the user's settings, allow picture in picture. */
    @PluginMethod
    public void pipInfo(PluginCall call) {
        JSObject out = new JSObject();
        out.put("available", pipAvailable());
        call.resolve(out);
    }

    /**
     * A video plays, or is about to (the next one after this): `playing`, its
     * `width` and `height`, and `rect`, where the picture is on the page in
     * CSS pixels. Off again when it is paused or closed.
     */
    @PluginMethod
    public void setPlaying(PluginCall call) {
        boolean on = call.getBoolean("playing", false);
        double width = call.getDouble("width", 0.0);
        double height = call.getDouble("height", 0.0);
        JSObject rect = call.getObject("rect");
        getActivity().runOnUiThread(() -> {
            playing = on;
            if (width > 0 && height > 0) aspect = aspectOf(width, height);
            if (rect != null) hint = windowRect(rect);
            WebView webView = getBridge().getWebView();
            if (webView instanceof PlayerWebView) ((PlayerWebView) webView).setKeepShown(on);
            updatePip();
            call.resolve();
        });
    }

    /** The player's own button. */
    @PluginMethod
    public void enterPip(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            JSObject out = new JSObject();
            out.put("entered", startPip());
            call.resolve(out);
        });
    }

    /** MainActivity: the user is leaving the app. Android 12 and later go in by themselves (auto-enter). */
    void userLeaving() {
        if (playing && Build.VERSION.SDK_INT < Build.VERSION_CODES.S) startPip();
    }

    /**
     * MainActivity. Closing the small window stops the activity before it
     * leaves picture in picture; opening it again resumes it.
     */
    void pipChanged(boolean active) {
        boolean closed = !active && !getActivity().getLifecycle().getCurrentState().isAtLeast(Lifecycle.State.STARTED);
        JSObject out = new JSObject();
        out.put("active", active);
        out.put("closed", closed);
        notifyListeners("pip", out);
    }

    private boolean pipAvailable() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false;
        Activity activity = getActivity();
        if (!activity.getPackageManager().hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)) return false;
        // Settings → Apps → Picture in picture can turn it off for the app.
        AppOpsManager ops = activity.getSystemService(AppOpsManager.class);
        if (ops == null) return true;
        String op = AppOpsManager.OPSTR_PICTURE_IN_PICTURE;
        int mode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
                ? ops.unsafeCheckOpNoThrow(op, Process.myUid(), activity.getPackageName())
                : ops.checkOpNoThrow(op, Process.myUid(), activity.getPackageName());
        return mode == AppOpsManager.MODE_ALLOWED;
    }

    private boolean startPip() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || !pipAvailable()) return false;
        Activity activity = getActivity();
        if (activity.isInPictureInPictureMode()) return true;
        try {
            return activity.enterPictureInPictureMode(pipParams());
        } catch (IllegalStateException | IllegalArgumentException e) {
            Log.w(TAG, "could not enter picture in picture", e);
            return false;
        }
    }

    private void updatePip() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || !pipAvailable()) return;
        try {
            getActivity().setPictureInPictureParams(pipParams());
        } catch (IllegalStateException | IllegalArgumentException e) {
            Log.w(TAG, "could not set the picture in picture parameters", e);
        }
    }

    private PictureInPictureParams pipParams() {
        PictureInPictureParams.Builder params = new PictureInPictureParams.Builder().setAspectRatio(aspect);
        if (hint != null) params.setSourceRectHint(hint);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) params.setAutoEnterEnabled(playing);
        return params.build();
    }

    private static Rational aspectOf(double width, double height) {
        double ratio = Math.max(1 / MAX_ASPECT, Math.min(MAX_ASPECT, width / height));
        return new Rational((int) Math.round(ratio * 10_000), 10_000);
    }

    /** The picture's place in the window, for the animation into the small window; null when it isn't all in it. */
    @Nullable
    private Rect windowRect(JSObject css) {
        WebView webView = getBridge().getWebView();
        if (webView == null) return null;
        float scale = getActivity().getResources().getDisplayMetrics().density;
        int[] at = new int[2];
        webView.getLocationInWindow(at);
        Rect r = new Rect(
                at[0] + Math.round((float) css.optDouble("x") * scale),
                at[1] + Math.round((float) css.optDouble("y") * scale),
                at[0] + Math.round((float) (css.optDouble("x") + css.optDouble("width")) * scale),
                at[1] + Math.round((float) (css.optDouble("y") + css.optDouble("height")) * scale));
        Rect window = new Rect(at[0], at[1], at[0] + webView.getWidth(), at[1] + webView.getHeight());
        return !r.isEmpty() && window.contains(r) ? r : null;
    }
}
