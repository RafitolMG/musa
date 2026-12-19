package com.rafitol.ytdownloader.media;

import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import android.support.v4.media.MediaDescriptionCompat;
import android.support.v4.media.session.MediaSessionCompat;
import android.support.v4.media.session.PlaybackStateCompat;
import android.util.Base64;
import android.view.View;
import android.webkit.WebView;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * The WebView player's side of PlaybackService: it reports what is playing and
 * gets the media commands back, as action callbacks (play, pause, next…) and as
 * events (browse, search, playFromId, playFromSearch, skipToQueueItem).
 */
@CapacitorPlugin(name = "MediaSession")
public class MediaSessionPlugin extends Plugin {
    /** Launch extra: started by PlaybackService, keep the app in the background. */
    public static final String EXTRA_BACKGROUND = "com.rafitol.ytdownloader.media.BACKGROUND";

    /** How long a command waits for JS to register its handler (WebView starting, page reloaded). */
    private static final long ACTION_WAIT_MS = 10_000;
    /** How long a page woken for a command stays awake; then it freezes a minute later, unless it sounds. */
    private static final long WAKE_MS = 20_000;

    private final Map<String, PluginCall> handlers = new ConcurrentHashMap<>();
    private final Handler main = new Handler(Looper.getMainLooper());
    /** Commands not delivered yet, in order. Only touched on the bridge thread. */
    private final ArrayDeque<Action> waiting = new ArrayDeque<>();
    /** Until when the WebView is told its window is visible though it isn't (main thread). */
    private long awakeUntil;

    private static final class Action {
        final String name;
        final JSObject data;
        final long at;

        Action(String name, JSObject data, long at) {
            this.name = name;
            this.data = data;
            this.at = at;
        }
    }

    @Override
    public void load() {
        main.post(() -> PlaybackService.attach(this));
    }

    @Override
    protected void handleOnDestroy() {
        main.post(() -> {
            main.removeCallbacks(sleep);
            PlaybackService.detach(this);
            // The WebView and its audio are gone.
            NowPlaying.state = PlaybackStateCompat.STATE_NONE;
            PlaybackService.stateChanged(getContext());
        });
    }

    // ── From the PlaybackService (main thread) ──────────────────────────────

    /**
     * Runs a JS action handler, or keeps the command until JS registers one.
     * On the bridge thread, like addListener and setActionHandler, so actions
     * and events reach JS in the order they came.
     */
    void fireAction(String action, JSObject data, long at) {
        data.put("action", action);
        wake();
        getBridge().execute(() -> {
            waiting.add(new Action(action, data, at));
            deliverActions();
        });
    }

    /** Kept until JS listens, so a command that started the app isn't lost. */
    void fireEvent(String event, JSObject data) {
        wake();
        // Plugin's listener maps aren't synchronized: addListener runs on the bridge thread.
        getBridge().execute(() -> notifyListeners(event, data, true));
    }

    /**
     * Chromium freezes a page that has been hidden and silent for a minute
     * ("stop in background"): with the app in the background, what the car,
     * a headset or the notification asks for would wait in the frozen page
     * until the app is opened again. A WebView whose window is visible thaws
     * its page, so it's told that until JS has had time to act. Also while
     * playing: only sound above a level counts as sound. Main thread.
     */
    private void wake() {
        WebView webView = getBridge().getWebView();
        if (webView == null || webView.getWindowVisibility() == View.VISIBLE) return;
        // Again each time: the window may have been shown and hidden since.
        webView.dispatchWindowVisibilityChanged(View.VISIBLE);
        long now = SystemClock.elapsedRealtime();
        awakeUntil = Math.max(awakeUntil, now + WAKE_MS);
        main.removeCallbacks(sleep);
        main.postDelayed(sleep, awakeUntil - now);
    }

    /** Back to what the window really is: hidden, unless the app was opened meanwhile. */
    private final Runnable sleep = () -> {
        WebView webView = getBridge().getWebView();
        if (webView != null) webView.dispatchWindowVisibilityChanged(webView.getWindowVisibility());
    };

    private void deliverActions() {
        long now = SystemClock.elapsedRealtime();
        while (!waiting.isEmpty()) {
            Action a = waiting.peek();
            if (now - a.at > ACTION_WAIT_MS) {
                waiting.poll();
                continue;
            }
            PluginCall handler = handlers.get(a.name);
            if (handler == null) return;
            waiting.poll();
            handler.resolve(a.data);
        }
    }

    // ── From JS ─────────────────────────────────────────────────────────────

    @PluginMethod
    public void setMetadata(PluginCall call) {
        String title = orEmpty(call.getString("title", ""));
        String artist = orEmpty(call.getString("artist", ""));
        String album = orEmpty(call.getString("album", ""));
        JSArray art = call.getArray("artwork");
        boolean clear = title.isEmpty() && artist.isEmpty() && album.isEmpty()
                && (art == null || art.length() == 0);
        Bitmap artwork = decodeArtwork(art);
        long at = SystemClock.elapsedRealtime();
        main.post(() -> {
            NowPlaying.title = title;
            NowPlaying.artist = artist;
            NowPlaying.album = album;
            NowPlaying.artwork = artwork;
            if (clear) {
                NowPlaying.durationMs = 0;
                NowPlaying.positionMs = 0;
                NowPlaying.positionAt = at;
            }
            PlaybackService.metadataChanged(getContext());
        });
        call.resolve();
    }

    @PluginMethod
    public void setPlaybackState(PluginCall call) {
        String value = call.getString("playbackState", "none");
        int state = "playing".equals(value) ? PlaybackStateCompat.STATE_PLAYING
                : "buffering".equals(value) ? PlaybackStateCompat.STATE_BUFFERING
                : "paused".equals(value) ? PlaybackStateCompat.STATE_PAUSED
                : PlaybackStateCompat.STATE_NONE;
        main.post(() -> {
            NowPlaying.rebase(SystemClock.elapsedRealtime());
            NowPlaying.state = state;
            PlaybackService.playbackStateSet(getContext());
        });
        call.resolve();
    }

    @PluginMethod
    public void setPositionState(PluginCall call) {
        long duration = Math.round(call.getDouble("duration", 0.0) * 1000);
        long position = Math.round(call.getDouble("position", 0.0) * 1000);
        float rate = call.getFloat("playbackRate", 1f);
        // When JS read it, not when the main thread gets to it.
        long at = SystemClock.elapsedRealtime();
        main.post(() -> {
            boolean durationChanged = duration != NowPlaying.durationMs;
            NowPlaying.durationMs = duration;
            NowPlaying.positionMs = position;
            NowPlaying.positionAt = at;
            NowPlaying.speed = rate == 0f ? 1f : rate;
            if (durationChanged) PlaybackService.metadataChanged(getContext());
            else PlaybackService.positionChanged(getContext());
        });
        call.resolve();
    }

    /** Something asked for couldn't play: the car shows the message. */
    @PluginMethod
    public void playFailed(PluginCall call) {
        String message = orEmpty(call.getString("message", ""));
        String reason = orEmpty(call.getString("reason", "other"));
        main.post(() -> PlaybackService.playFailed(reason, message));
        call.resolve();
    }

    /** Lists whose data changed: the car reloads the ones it's showing. */
    @PluginMethod
    public void browseChanged(PluginCall call) {
        List<String> parentIds = PlaybackService.strings(call.getArray("parentIds", new JSArray()));
        main.post(() -> PlaybackService.browseChanged(parentIds));
        call.resolve();
    }

    @PluginMethod
    public void clearBrowse(PluginCall call) {
        main.post(() -> PlaybackService.clearBrowse(getContext()));
        call.resolve();
    }

    /**
     * A new page: the handlers of the previous one point at callbacks that no
     * longer exist. Commands still waiting for a handler are kept.
     */
    @PluginMethod
    public void reset(PluginCall call) {
        for (PluginCall handler : handlers.values()) getBridge().releaseCall(handler);
        handlers.clear();
        call.resolve();
    }

    /**
     * Bridge.reset calls it as each page starts: from then on commands wait for
     * the new page's handlers instead of going to the old ones.
     */
    @Override
    public void removeAllListeners() {
        super.removeAllListeners();
        handlers.clear();
    }

    @PluginMethod(returnType = PluginMethod.RETURN_CALLBACK)
    public void setActionHandler(PluginCall call) {
        String action = call.getString("action");
        if (action == null) {
            call.reject("action is required");
            return;
        }
        call.setKeepAlive(true);
        PluginCall previous = handlers.put(action, call);
        if (previous != null) getBridge().releaseCall(previous);
        deliverActions();
    }

    @PluginMethod
    public void removeActionHandler(PluginCall call) {
        PluginCall previous = handlers.remove(call.getString("action", ""));
        if (previous != null) getBridge().releaseCall(previous);
        call.resolve();
    }

    /** The upcoming songs, for Android Auto's queue view. Ids are queue positions. */
    @PluginMethod
    public void setQueue(PluginCall call) {
        JSArray items = call.getArray("items", new JSArray());
        long active = call.getData().optLong("activeId", MediaSessionCompat.QueueItem.UNKNOWN_ID);
        List<MediaSessionCompat.QueueItem> queue = new ArrayList<>();
        for (int i = 0; i < items.length(); i++) {
            JSONObject item = items.optJSONObject(i);
            if (item == null) continue;
            MediaDescriptionCompat.Builder d = new MediaDescriptionCompat.Builder()
                    .setMediaId("queue:" + item.optLong("id"))
                    .setTitle(item.optString("title"))
                    .setSubtitle(item.optString("subtitle"));
            List<String> art = PlaybackService.strings(item.optJSONArray("art"));
            if (!art.isEmpty()) d.setIconUri(ArtworkProvider.uriFor(getContext(), art));
            queue.add(new MediaSessionCompat.QueueItem(d.build(), item.optLong("id")));
        }
        main.post(() -> {
            NowPlaying.queue = queue;
            NowPlaying.activeQueueId = active;
            PlaybackService.queueChanged();
        });
        call.resolve();
    }

    /** JS's answer to a "browse" or "search" event; without items it couldn't load them. */
    @PluginMethod
    public void browseResult(PluginCall call) {
        String requestId = call.getString("requestId");
        JSONArray items = call.getArray("items", null);
        if (requestId != null) main.post(() -> PlaybackService.deliverBrowse(requestId, items));
        call.resolve();
    }

    /** Every list Android Auto can open, kept for when the app isn't running. */
    @PluginMethod
    public void cacheBrowse(PluginCall call) {
        JSONObject lists = call.getObject("lists");
        if (lists != null) main.post(() -> PlaybackService.cacheBrowse(getContext(), lists));
        call.resolve();
    }

    /**
     * Whether Android Auto can start the app to play: Android only lets an app
     * in the background start itself with "display over other apps".
     */
    @PluginMethod
    public void carCanLaunch(PluginCall call) {
        JSObject out = new JSObject();
        out.put("allowed", canLaunchFromBackground(getContext()));
        call.resolve(out);
    }

    @PluginMethod
    public void openCarLaunchSettings(PluginCall call) {
        Uri app = Uri.parse("package:" + getContext().getPackageName());
        try {
            getContext().startActivity(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, app)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        } catch (ActivityNotFoundException e) {
            // Some phones don't have that screen: the app's own settings page.
            try {
                getContext().startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, app)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            } catch (ActivityNotFoundException again) {
                call.reject("no settings screen");
                return;
            }
        }
        call.resolve();
    }

    private static String orEmpty(String s) {
        return s == null ? "" : s;
    }

    static boolean canLaunchFromBackground(Context context) {
        return Build.VERSION.SDK_INT < Build.VERSION_CODES.Q || Settings.canDrawOverlays(context);
    }

    /**
     * Only `data:` URLs: the JS side never hands over a network URL (a fetch on
     * this thread could hang or fail with no network).
     */
    private static Bitmap decodeArtwork(JSArray artwork) {
        if (artwork == null) return null;
        for (int i = 0; i < artwork.length(); i++) {
            JSONObject a = artwork.optJSONObject(i);
            String src = a == null ? null : a.optString("src");
            if (src == null || !src.startsWith("data:")) continue;
            int comma = src.indexOf(";base64,");
            if (comma < 0) continue;
            try {
                byte[] bytes = Base64.decode(src.substring(comma + 8), Base64.DEFAULT);
                Bitmap bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
                if (bitmap != null) return bitmap;
            } catch (IllegalArgumentException ignored) {
                // malformed base64
            }
        }
        return null;
    }
}
