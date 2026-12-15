package com.rafitol.ytdownloader.media;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.AudioManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.Process;
import android.os.SystemClock;
import android.support.v4.media.MediaBrowserCompat.MediaItem;
import android.support.v4.media.MediaDescriptionCompat;
import android.support.v4.media.MediaMetadataCompat;
import android.support.v4.media.session.MediaSessionCompat;
import android.support.v4.media.session.PlaybackStateCompat;
import android.util.Log;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;
import androidx.media.MediaBrowserServiceCompat;
import androidx.media.MediaSessionManager;
import androidx.media.app.NotificationCompat.MediaStyle;
import androidx.media.session.MediaButtonReceiver;
import androidx.media.utils.MediaConstants;

import com.getcapacitor.JSObject;
import com.rafitol.ytdownloader.R;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * The app's media session, exposed as a MediaBrowserService so Android Auto
 * lists the app, browses and searches its music and shows the full player.
 *
 * Playback itself stays in the WebView: commands go to JS through
 * MediaSessionPlugin, and so do browse and search requests, which JS answers
 * with the same data the app shows. When the WebView isn't running (Android
 * Auto woke the process), browsing and searching answer with the last results,
 * and playing starts the app in the background if the user allowed it, or asks
 * them to open it on the phone.
 *
 * While something plays the service runs in the foreground: that is what
 * keeps the WebView's audio alive with the screen off.
 */
public class PlaybackService extends MediaBrowserServiceCompat {
    private static final String TAG = "PlaybackService";

    static final String ACTION_FOREGROUND = "com.rafitol.ytdownloader.media.FOREGROUND";
    static final String ROOT_ID = "root";
    /** For clients that may control the session but not list the library. */
    private static final String EMPTY_ROOT_ID = "empty";
    /** The row shown where a list needs the app open; picking it says so. "open_app|<parentId>" in a list. */
    private static final String OPEN_APP_ID = "open_app";
    private static final String CHANNEL_ID = "playback";
    private static final int NOTIFICATION_ID = 1;
    private static final long BROWSE_TIMEOUT_MS = 12_000;
    private static final long SEARCH_TIMEOUT_MS = 10_000;
    private static final long IDLE_FOREGROUND_MS = 20_000;
    /** A pause this long lets go of the notification, so it can be swiped away. */
    private static final long PAUSED_FOREGROUND_MS = 10 * 60_000;
    /** How long a WebView started from the background gets to come up. */
    private static final long LAUNCH_TIMEOUT_MS = 20_000;
    /** By then the activity is created and the plugin loaded, even on a cold start. */
    private static final long RELAUNCH_MS = 5_000;
    private static final int RELAUNCHES = 2;
    /** Same as JS with its own resume point. */
    private static final long SAVE_POSITION_MS = 15_000;
    /** How long JS gets to start playing what the car asked for. */
    private static final long REQUEST_TIMEOUT_MS = 15_000;
    /** A command kept for the closed app; any older isn't what the user wants now. */
    private static final long PENDING_TTL_MS = 2 * 60_000;
    /** A non-fatal error goes out only with the states published this soon after it. */
    private static final long SOFT_ERROR_MS = 5_000;
    /** A track change is several updates in a row; the system drops notifications past ~5 a second. */
    private static final long NOTIFY_DELAY_MS = 150;
    private static final int MAX_ITEMS = 300;
    private static final int MAX_SEARCH = 50;
    private static final int MAX_LATE = 32;
    /** The last song, for the car to show with the app closed, even in a new process. */
    private static final String LAST_PREFS = "now_playing";
    private static final String LAST_ART = "now_playing.jpg";

    /** Android Auto, Assistant, Wear OS and the car simulator, besides the system. */
    private static final Set<String> TRUSTED_CALLERS = new HashSet<>(Arrays.asList(
            "com.google.android.projection.gearhead",
            "com.google.android.carassistant",
            "com.google.android.googlequicksearchbox",
            "com.google.android.wearable.app",
            "com.google.android.autosimulator"));

    private static final long ACTIONS = PlaybackStateCompat.ACTION_PLAY
            | PlaybackStateCompat.ACTION_PAUSE
            | PlaybackStateCompat.ACTION_PLAY_PAUSE
            | PlaybackStateCompat.ACTION_STOP
            | PlaybackStateCompat.ACTION_SEEK_TO
            | PlaybackStateCompat.ACTION_SKIP_TO_NEXT
            | PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS
            | PlaybackStateCompat.ACTION_SKIP_TO_QUEUE_ITEM
            | PlaybackStateCompat.ACTION_PLAY_FROM_MEDIA_ID
            | PlaybackStateCompat.ACTION_PLAY_FROM_SEARCH;

    private static final Handler main = new Handler(Looper.getMainLooper());
    private static final ExecutorService io = Executors.newSingleThreadExecutor();

    @Nullable private static PlaybackService instance;
    @Nullable private static MediaSessionPlugin plugin;
    /** It has played since the foreground service started: a pause keeps the service. */
    private static boolean played;
    /** The cover last written to LAST_ART. */
    @Nullable private static Bitmap savedArt;

    private MediaSessionCompat session;
    private boolean foreground;
    /** Out of the foreground after a long pause, with the notification left up. */
    private boolean detached;
    /** When the pause that keeps the service began; 0 if it isn't kept for one. */
    private long pausedSince;
    /** Set by media commands, which may start the service ahead of the player. */
    private long keepForegroundUntil;
    private final Map<String, BrowseRequest> browseRequests = new HashMap<>();
    /** Requests answered from the cache on time-out; JS's answer may still come. */
    private final Map<String, BrowseRequest> late = new LinkedHashMap<String, BrowseRequest>() {
        @Override
        protected boolean removeEldestEntry(Map.Entry<String, BrowseRequest> eldest) {
            return size() > MAX_LATE;
        }
    };
    /** Lists answered from the cache, to refresh once the app answers again. */
    private final Set<String> staleParents = new HashSet<>();
    private final Map<String, Boolean> clients = new HashMap<>();

    /** A command that arrived while the WebView was down; replayed when it attaches. */
    @Nullable private String pendingEvent;
    @Nullable private JSObject pendingData;
    private long pendingAt;
    private boolean pendingRequest;
    private final List<PendingAction> pendingActions = new ArrayList<>();
    /** Something was asked for with no WebView to play it. */
    private boolean needsApp;
    /** The app is being started in the background. */
    private boolean launching;
    private int relaunches;
    /** The car asked to play something and it hasn't started yet. */
    private boolean requesting;
    @Nullable private CarError error;
    private boolean noisyRegistered;
    private boolean notifyPosted;
    @Nullable private String shownKey;

    private static final class BrowseRequest {
        /** Null for a search. */
        @Nullable final String parentId;
        @Nullable final String query;
        final Result<List<MediaItem>> result;
        /** False once the cache was cleared: the answer may be from the old account. */
        boolean cacheable = true;
        /** Waiting for the app, which is being started. */
        boolean waiting;

        BrowseRequest(@Nullable String parentId, @Nullable String query, Result<List<MediaItem>> result) {
            this.parentId = parentId;
            this.query = query;
            this.result = result;
        }
    }

    private static final class PendingAction {
        final String name;
        final JSObject data;
        final long at;

        PendingAction(String name, JSObject data, long at) {
            this.name = name;
            this.data = data;
            this.at = at;
        }
    }

    private static final class CarError {
        final int code;
        final String message;
        final long at;
        /** Nothing was loaded when it failed: STATE_ERROR until something plays or a new command. */
        final boolean fatal;

        CarError(int code, String message, long at, boolean fatal) {
            this.code = code;
            this.message = message;
            this.at = at;
            this.fatal = fatal;
        }
    }

    // ── Called by the plugin (main thread) ──────────────────────────────────

    static void attach(MediaSessionPlugin p) {
        plugin = p;
        if (instance != null) instance.attached(p);
    }

    static void detach(MediaSessionPlugin p) {
        if (plugin == p) plugin = null;
    }

    /** JS reported a new playback state. */
    static void playbackStateSet(Context context) {
        saveLast(context);
        if (instance != null) instance.keepSavingPosition();
        if (instance != null && NowPlaying.wantsAudio()) {
            // What the car asked for is under way, and whatever failed before is over.
            instance.endRequest();
            instance.error = null;
        }
        stateChanged(context);
    }

    /** The player's state changed: start, refresh or stop the foreground service. */
    static void stateChanged(Context context) {
        if (NowPlaying.wantsAudio()) {
            played = true;
            if (instance == null || !instance.foreground) startForegroundService(context);
        } else if (NowPlaying.state == PlaybackStateCompat.STATE_NONE) {
            played = false;
        }
        if (instance != null) {
            instance.setNoisyReceiver(NowPlaying.wantsAudio());
            instance.changed();
        }
    }

    static void metadataChanged(Context context) {
        saveLast(context);
        if (instance != null) instance.refresh(true);
    }

    static void positionChanged(Context context) {
        if (!NowPlaying.wantsAudio()) saveLast(context);
        if (instance != null) instance.refresh(false);
    }

    static void queueChanged() {
        if (instance == null) return;
        instance.session.setQueue(NowPlaying.queue.isEmpty() ? null : NowPlaying.queue);
        instance.refresh(false);
    }

    static void playFailed(String reason, String message) {
        if (instance != null) instance.fail(errorCode(reason), message);
    }

    static void browseChanged(List<String> parentIds) {
        if (instance == null) return;
        for (String parentId : parentIds) {
            instance.staleParents.remove(parentId);
            instance.notifyChildrenChanged(parentId);
        }
    }

    /** Logged out or another account: nothing of the old tree may show. */
    static void clearBrowse(Context context) {
        BrowseCache.clear(context);
        forgetLast(context);
        if (instance == null) return;
        instance.staleParents.clear();
        instance.late.clear();
        for (BrowseRequest r : instance.browseRequests.values()) r.cacheable = false;
        for (String parentId : new String[] {ROOT_ID, "home", "explore", "library"}) {
            instance.notifyChildrenChanged(parentId);
        }
    }

    /** The whole browse tree, sent while the app runs; with the app closed it's all there is to show. */
    static void cacheBrowse(Context context, JSONObject lists) {
        BrowseCache.putAll(context, lists);
    }

    static void deliverBrowse(String requestId, @Nullable JSONArray items) {
        if (instance == null) return;
        if (items != null) {
            instance.answer(requestId, items);
        } else {
            instance.late.remove(requestId);
            instance.answerFromCache(requestId);
        }
    }

    private static void startForegroundService(Context context) {
        try {
            ContextCompat.startForegroundService(context,
                    new Intent(context, PlaybackService.class).setAction(ACTION_FOREGROUND));
        } catch (RuntimeException e) {
            // Android 12+ refuses it from the background outside the media-command grace window.
            Log.w(TAG, "could not start the foreground service", e);
        }
    }

    /** What JS reported last, kept for when the app is closed. */
    private static void saveLast(Context context) {
        if (plugin == null) return;
        if (NowPlaying.title.isEmpty()) {
            forgetLast(context);
            return;
        }
        Context app = context.getApplicationContext();
        app.getSharedPreferences(LAST_PREFS, Context.MODE_PRIVATE).edit()
                .putString("title", NowPlaying.title)
                .putString("artist", NowPlaying.artist)
                .putString("album", NowPlaying.album)
                .putLong("duration", NowPlaying.durationMs)
                .putLong("position", NowPlaying.positionNow(SystemClock.elapsedRealtime()))
                .apply();
        Bitmap art = NowPlaying.artwork;
        if (art == savedArt) return;
        savedArt = art;
        File file = new File(app.getFilesDir(), LAST_ART);
        io.execute(() -> {
            if (art == null) {
                if (file.exists() && !file.delete()) Log.w(TAG, "could not delete the last cover");
                return;
            }
            try (FileOutputStream out = new FileOutputStream(file)) {
                art.compress(Bitmap.CompressFormat.JPEG, 90, out);
            } catch (IOException e) {
                Log.w(TAG, "could not save the last cover", e);
            }
        });
    }

    /** While it plays, so the car shows about where it was if the app gets killed. */
    private void keepSavingPosition() {
        main.removeCallbacks(savePosition);
        if (NowPlaying.state == PlaybackStateCompat.STATE_PLAYING) {
            main.postDelayed(savePosition, SAVE_POSITION_MS);
        }
    }

    private final Runnable savePosition = () -> {
        saveLast(this);
        keepSavingPosition();
    };

    private static void forgetLast(Context context) {
        Context app = context.getApplicationContext();
        app.getSharedPreferences(LAST_PREFS, Context.MODE_PRIVATE).edit().clear().apply();
        savedArt = null;
        File file = new File(app.getFilesDir(), LAST_ART);
        io.execute(() -> {
            if (file.exists() && !file.delete()) Log.w(TAG, "could not delete the last cover");
        });
    }

    /** A new process: the song the car showed last time, so play can resume it. */
    private void restoreLast() {
        SharedPreferences prefs = getSharedPreferences(LAST_PREFS, MODE_PRIVATE);
        String title = prefs.getString("title", "");
        if (title == null || title.isEmpty()) return;
        NowPlaying.title = title;
        NowPlaying.artist = prefs.getString("artist", "");
        NowPlaying.album = prefs.getString("album", "");
        NowPlaying.durationMs = prefs.getLong("duration", 0);
        NowPlaying.positionMs = prefs.getLong("position", 0);
        NowPlaying.positionAt = SystemClock.elapsedRealtime();
        File art = new File(getFilesDir(), LAST_ART);
        if (art.exists()) NowPlaying.artwork = BitmapFactory.decodeFile(art.getPath());
        savedArt = NowPlaying.artwork;
    }

    private static int errorCode(String reason) {
        switch (reason) {
            case "auth": return PlaybackStateCompat.ERROR_CODE_AUTHENTICATION_EXPIRED;
            case "endOfQueue": return PlaybackStateCompat.ERROR_CODE_END_OF_QUEUE;
            case "notFound": return PlaybackStateCompat.ERROR_CODE_NOT_SUPPORTED;
            default: return PlaybackStateCompat.ERROR_CODE_APP_ERROR;
        }
    }

    // ── Service ─────────────────────────────────────────────────────────────

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        session = new MediaSessionCompat(this, "ytDownloader");
        session.setCallback(callback);
        session.setSessionActivity(openAppIntent());
        session.setQueueTitle(getString(R.string.queue_title));
        setSessionToken(session.getSessionToken());
        // Where the browse cache used to live, before BrowseCache.
        deleteSharedPreferences("android_auto_browse");

        NotificationManager nm = getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && nm != null) {
            nm.createNotificationChannel(new NotificationChannel(
                    CHANNEL_ID, getString(R.string.playback_channel), NotificationManager.IMPORTANCE_LOW));
        }
        if (!NowPlaying.queue.isEmpty()) session.setQueue(NowPlaying.queue);
        if (plugin == null && NowPlaying.title.isEmpty()) restoreLast();
        setNoisyReceiver(NowPlaying.wantsAudio());
        refresh(true);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        // Any start may be a startForegroundService: ours, MediaButtonReceiver's
        // for a media button with the service stopped, or another app's. Not
        // going foreground in time kills the process.
        if (!foreground) {
            try {
                goForeground();
            } catch (RuntimeException e) {
                // A plain startService from the background, which doesn't need it.
                Log.w(TAG, "could not go foreground", e);
            }
        }
        if (intent != null && Intent.ACTION_MEDIA_BUTTON.equals(intent.getAction())) {
            // The key comes back to the session through the system, and play/pause
            // waits out a double tap: stopping now would release the session first.
            keepForegroundUntil = Math.max(keepForegroundUntil, SystemClock.elapsedRealtime() + IDLE_FOREGROUND_MS);
            MediaButtonReceiver.handleIntent(session, intent);
        }
        if (foreground) stopIfIdle();
        else stopSelf(startId);
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        main.removeCallbacks(launchTimeout);
        main.removeCallbacks(relaunch);
        main.removeCallbacks(savePosition);
        main.removeCallbacks(requestTimeout);
        main.removeCallbacks(idleCheck);
        main.removeCallbacks(notifyNow);
        main.removeCallbacks(dropPending);
        setNoisyReceiver(false);
        for (BrowseRequest r : browseRequests.values()) r.result.sendResult(new ArrayList<>());
        browseRequests.clear();
        session.setActive(false);
        session.release();
        if (instance == this) instance = null;
        super.onDestroy();
    }

    private void goForeground() {
        int type = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
                ? ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK : 0;
        ServiceCompat.startForeground(this, NOTIFICATION_ID, buildNotification(), type);
        foreground = true;
        detached = false;
        shownKey = visibleKey();
    }

    private final Runnable idleCheck = this::stopIfIdle;

    /**
     * Started only to play, the service stays while the car waits for what it
     * asked and through pauses (Android 17 mutes background audio without
     * one), up to PAUSED_FOREGROUND_MS: a notification of a foreground service
     * can't be swiped away.
     */
    private void stopIfIdle() {
        main.removeCallbacks(idleCheck);
        if (!foreground) {
            if (detached && !NowPlaying.isActive()) dropDetached();
            return;
        }
        if (NowPlaying.wantsAudio() || requesting) {
            pausedSince = 0;
            return;
        }
        long now = SystemClock.elapsedRealtime();
        boolean paused = NowPlaying.state == PlaybackStateCompat.STATE_PAUSED && played;
        if (!paused) pausedSince = 0;
        else if (pausedSince == 0) pausedSince = now;
        long until = paused
                ? Math.max(pausedSince + PAUSED_FOREGROUND_MS, keepForegroundUntil) : keepForegroundUntil;
        if (until > now) main.postDelayed(idleCheck, until - now + 100);
        else if (paused) detach();
        else stopForegroundService();
    }

    /** The notification stays, to resume from it, but it can be swiped away now (that's a stop). */
    private void detach() {
        pausedSince = 0;
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_DETACH);
        foreground = false;
        detached = true;
    }

    /** Nothing to resume any more: the notification left by a long pause goes too. */
    private void dropDetached() {
        detached = false;
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm != null) nm.cancel(NOTIFICATION_ID);
        stopSelf();
    }

    private void stopForegroundService() {
        main.removeCallbacks(idleCheck);
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
        foreground = false;
        played = false;
        stopSelf(); // stays alive while Android Auto is bound
    }

    /**
     * Media commands come with a short grace period for starting a foreground
     * service from the background; use it before JS plays.
     */
    private void holdForeground(long ms) {
        keepForegroundUntil = Math.max(keepForegroundUntil, SystemClock.elapsedRealtime() + ms);
        if (!foreground) startForegroundService(this);
    }

    private void changed() {
        refresh(false);
        stopIfIdle();
    }

    private void refresh(boolean metadata) {
        if (metadata) {
            session.setMetadata(new MediaMetadataCompat.Builder()
                    .putString(MediaMetadataCompat.METADATA_KEY_TITLE, NowPlaying.title)
                    .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, NowPlaying.artist)
                    .putString(MediaMetadataCompat.METADATA_KEY_ALBUM, NowPlaying.album)
                    .putBitmap(MediaMetadataCompat.METADATA_KEY_ALBUM_ART, NowPlaying.artwork)
                    .putLong(MediaMetadataCompat.METADATA_KEY_DURATION, NowPlaying.durationMs)
                    .build());
        }
        long now = SystemClock.elapsedRealtime();
        // Reported once, when it happens: not again with every later update.
        if (error != null && !error.fatal && now - error.at >= SOFT_ERROR_MS) error = null;
        // No REWIND / FAST_FORWARD: with them Android Auto shows ±10 s buttons
        // instead of previous/next, as for a podcast.
        PlaybackStateCompat.Builder state = new PlaybackStateCompat.Builder()
                .setActions(ACTIONS)
                .setActiveQueueItemId(NowPlaying.activeQueueId);
        if (needsApp) {
            // Android Auto shows the message with a button that opens the app.
            state.setState(PlaybackStateCompat.STATE_ERROR, 0, 0f, now)
                    .setErrorMessage(PlaybackStateCompat.ERROR_CODE_APP_ERROR, getString(R.string.open_app_to_play))
                    .setExtras(resolution(R.string.open_app));
        } else if (requesting) {
            state.setState(PlaybackStateCompat.STATE_CONNECTING, NowPlaying.positionNow(now), 0f, now);
        } else if (error != null && error.fatal) {
            state.setState(PlaybackStateCompat.STATE_ERROR, 0, 0f, now);
            setError(state, error);
        } else {
            int shown = NowPlaying.state;
            // The app is closed: its last song, paused, so play in the car resumes it.
            if (shown == PlaybackStateCompat.STATE_NONE && plugin == null && !NowPlaying.title.isEmpty()) {
                shown = PlaybackStateCompat.STATE_PAUSED;
            }
            // Only PLAYING advances: some controllers extrapolate any non-zero speed.
            float speed = shown == PlaybackStateCompat.STATE_PLAYING ? NowPlaying.speed : 0f;
            state.setState(shown, NowPlaying.positionMs, speed, NowPlaying.positionAt);
            if (error != null) setError(state, error);
        }
        session.setPlaybackState(state.build());
        session.setActive(NowPlaying.isActive() || needsApp || requesting || error != null);

        if (foreground && !visibleKey().equals(shownKey)) scheduleNotify();
    }

    private void setError(PlaybackStateCompat.Builder state, CarError e) {
        state.setErrorMessage(e.code, e.message);
        if (e.code == PlaybackStateCompat.ERROR_CODE_AUTHENTICATION_EXPIRED) {
            state.setExtras(resolution(R.string.open_musa));
        }
    }

    private Bundle resolution(int label) {
        Bundle extras = new Bundle();
        extras.putString(MediaConstants.PLAYBACK_STATE_EXTRAS_KEY_ERROR_RESOLUTION_ACTION_LABEL, getString(label));
        extras.putParcelable(MediaConstants.PLAYBACK_STATE_EXTRAS_KEY_ERROR_RESOLUTION_ACTION_INTENT,
                openAppIntent());
        return extras;
    }

    private void fail(int code, String message) {
        endRequest();
        error = new CarError(code, message.isEmpty() ? getString(R.string.could_not_play) : message,
                SystemClock.elapsedRealtime(), !NowPlaying.isActive());
        changed();
    }

    /** What the notification shows: not the position nor the queue. */
    private static String visibleKey() {
        return NowPlaying.title + '\n' + NowPlaying.artist + '\n' + NowPlaying.album + '\n'
                + System.identityHashCode(NowPlaying.artwork) + '\n' + NowPlaying.wantsAudio();
    }

    private void scheduleNotify() {
        if (notifyPosted) return;
        notifyPosted = true;
        main.postDelayed(notifyNow, NOTIFY_DELAY_MS);
    }

    private final Runnable notifyNow = () -> {
        notifyPosted = false;
        if (!foreground) return;
        String key = visibleKey();
        if (key.equals(shownKey)) return;
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm == null) return;
        shownKey = key;
        nm.notify(NOTIFICATION_ID, buildNotification());
    };

    private Notification buildNotification() {
        boolean playing = NowPlaying.wantsAudio();
        String title = NowPlaying.title.isEmpty() ? getString(R.string.app_name) : NowPlaying.title;
        return new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_music)
                .setContentTitle(title)
                .setContentText(NowPlaying.artist)
                .setSubText(NowPlaying.album.isEmpty() ? null : NowPlaying.album)
                .setLargeIcon(NowPlaying.artwork)
                .setContentIntent(openAppIntent())
                .setDeleteIntent(MediaButtonReceiver.buildMediaButtonPendingIntent(
                        this, PlaybackStateCompat.ACTION_STOP))
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setOnlyAlertOnce(true)
                .setSilent(true)
                .addAction(R.drawable.ic_media_previous, getString(R.string.media_previous),
                        MediaButtonReceiver.buildMediaButtonPendingIntent(
                                this, PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS))
                .addAction(playing ? R.drawable.ic_media_pause : R.drawable.ic_media_play,
                        getString(playing ? R.string.media_pause : R.string.media_play),
                        MediaButtonReceiver.buildMediaButtonPendingIntent(
                                this, PlaybackStateCompat.ACTION_PLAY_PAUSE))
                .addAction(R.drawable.ic_media_next, getString(R.string.media_next),
                        MediaButtonReceiver.buildMediaButtonPendingIntent(
                                this, PlaybackStateCompat.ACTION_SKIP_TO_NEXT))
                .setStyle(new MediaStyle()
                        .setMediaSession(session.getSessionToken())
                        .setShowActionsInCompactView(0, 1, 2))
                .build();
    }

    private PendingIntent openAppIntent() {
        Intent intent = getPackageManager().getLaunchIntentForPackage(getPackageName());
        if (intent == null) intent = new Intent();
        intent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return PendingIntent.getActivity(this, 0, intent,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    /** Headphones, Bluetooth or the car gone: Android would carry on through the speaker. */
    private final BroadcastReceiver noisy = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (!AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction())) return;
            cancelRequest();
            action("pause", null);
        }
    };

    private void setNoisyReceiver(boolean on) {
        if (on == noisyRegistered) return;
        if (on) {
            ContextCompat.registerReceiver(this, noisy,
                    new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY), ContextCompat.RECEIVER_NOT_EXPORTED);
        } else {
            unregisterReceiver(noisy);
        }
        noisyRegistered = on;
    }

    // ── The app in the background ───────────────────────────────────────────

    private void attached(MediaSessionPlugin p) {
        launching = false;
        needsApp = false;
        main.removeCallbacks(launchTimeout);
        main.removeCallbacks(relaunch);
        main.removeCallbacks(dropPending);
        long now = SystemClock.elapsedRealtime();
        if (pendingEvent != null && now - pendingAt < PENDING_TTL_MS) {
            p.fireEvent(pendingEvent, pendingData);
            if (pendingRequest) {
                // JS has it now: from here, the same wait as with the app open.
                keepForegroundUntil = Math.max(keepForegroundUntil, now + IDLE_FOREGROUND_MS);
                startRequest();
            } else {
                endRequest();
            }
        } else {
            endRequest();
        }
        pendingEvent = null;
        pendingData = null;
        for (PendingAction a : pendingActions) p.fireAction(a.name, a.data, a.at);
        pendingActions.clear();
        for (Map.Entry<String, BrowseRequest> e : browseRequests.entrySet()) {
            if (!e.getValue().waiting) continue;
            e.getValue().waiting = false;
            askJs(p, e.getKey(), e.getValue());
        }
        changed();
        for (String parentId : staleParents) notifyChildrenChanged(parentId);
        staleParents.clear();
    }

    /** Starts the app without bringing it to the front, so its WebView can play or answer. */
    private void launchApp() {
        // Again would bring the app to the front.
        if (!launching) {
            startAppInBackground();
            relaunches = 0;
            main.removeCallbacks(relaunch);
            main.postDelayed(relaunch, RELAUNCH_MS);
        }
        launching = true;
        main.removeCallbacks(launchTimeout);
        main.postDelayed(launchTimeout, LAUNCH_TIMEOUT_MS);
    }

    private void startAppInBackground() {
        Intent intent = getPackageManager().getLaunchIntentForPackage(getPackageName());
        if (intent == null) return;
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_NO_ANIMATION);
        intent.putExtra(MediaSessionPlugin.EXTRA_BACKGROUND, true);
        try {
            startActivity(intent);
        } catch (RuntimeException e) {
            Log.w(TAG, "could not start the app", e);
        }
    }

    /**
     * If another app comes to the front in that same instant, Android leaves ours
     * behind it without creating the activity, and nothing else would start it.
     */
    private final Runnable relaunch = new Runnable() {
        @Override
        public void run() {
            if (!launching || plugin != null) return;
            Log.i(TAG, "the app did not start, trying again");
            startAppInBackground();
            if (++relaunches < RELAUNCHES) main.postDelayed(this, RELAUNCH_MS);
        }
    };

    /** The app never came up. */
    private final Runnable launchTimeout = () -> {
        launching = false;
        main.removeCallbacks(relaunch);
        pendingActions.clear();
        for (Iterator<BrowseRequest> it = browseRequests.values().iterator(); it.hasNext(); ) {
            BrowseRequest r = it.next();
            if (!r.waiting) continue;
            it.remove();
            if (r.parentId != null) staleParents.add(r.parentId);
            r.result.sendResult(openAppRow(r.parentId == null
                    ? R.string.open_app_to_search : R.string.open_app_to_browse, r.parentId));
        }
        if (requesting) {
            endRequest();
            // Still there for when the user opens it.
            if (pendingEvent != null) needsApp = true;
        }
        changed();
    };

    /** JS got the request but nothing started playing. */
    private final Runnable requestTimeout = () -> {
        if (requesting) fail(PlaybackStateCompat.ERROR_CODE_APP_ERROR, getString(R.string.could_not_play));
    };

    private final Runnable dropPending = () -> {
        pendingEvent = null;
        pendingData = null;
        if (needsApp) {
            needsApp = false;
            changed();
        }
    };

    private void startRequest() {
        requesting = true;
        main.removeCallbacks(requestTimeout);
        main.postDelayed(requestTimeout, REQUEST_TIMEOUT_MS);
    }

    private void endRequest() {
        requesting = false;
        main.removeCallbacks(requestTimeout);
    }

    /** What the closed app was asked for, given up: the user paused, stopped or moved on. */
    private void dropPendingEvent() {
        if (pendingEvent == null) return;
        pendingEvent = null;
        pendingData = null;
        pendingActions.clear();
        main.removeCallbacks(dropPending);
        needsApp = false;
        endRequest();
        changed();
    }

    // ── Commands ────────────────────────────────────────────────────────────

    private final MediaSessionCompat.Callback callback = new MediaSessionCompat.Callback() {
        @Override
        public void onPlay() {
            commandArrived();
            if (!NowPlaying.isActive()) {
                // Nothing loaded: JS resumes what it had, or plays the default music.
                event("playFromSearch", query(""), true);
                return;
            }
            mayPlay();
            action("play", null);
        }

        @Override
        public void onPause() {
            commandArrived();
            cancelRequest();
            action("pause", null);
        }

        @Override
        public void onSkipToNext() {
            commandArrived();
            mayPlay();
            action("nexttrack", null);
        }

        @Override
        public void onSkipToPrevious() {
            commandArrived();
            mayPlay();
            action("previoustrack", null);
        }

        @Override
        public void onStop() {
            commandArrived();
            // Nothing is going to play: no grace period to wait out (swiping the
            // notification away starts the service just to send this).
            keepForegroundUntil = 0;
            cancelRequest();
            action("stop", null);
            stopIfIdle();
        }

        @Override
        public void onSeekTo(long pos) {
            commandArrived();
            JSObject data = new JSObject();
            data.put("seekTime", pos / 1000.0);
            action("seekto", data);
        }

        @Override
        public void onSkipToQueueItem(long id) {
            commandArrived();
            JSObject data = new JSObject();
            data.put("id", id);
            event("skipToQueueItem", data, false);
        }

        @Override
        public void onPlayFromMediaId(String mediaId, Bundle extras) {
            commandArrived();
            String inList = OPEN_APP_ID + '|';
            if (OPEN_APP_ID.equals(mediaId) || mediaId.startsWith(inList)) {
                if (plugin == null) {
                    needsApp = true;
                    // A pending command's time-out takes it away too.
                    if (pendingEvent == null) {
                        main.removeCallbacks(dropPending);
                        main.postDelayed(dropPending, PENDING_TTL_MS);
                    }
                    changed();
                } else if (mediaId.startsWith(inList)) {
                    // A row left from when the app was closed: the list it's in loads again.
                    notifyChildrenChanged(mediaId.substring(inList.length()));
                }
                return;
            }
            JSObject data = new JSObject();
            data.put("mediaId", mediaId);
            event("playFromId", data, true);
        }

        @Override
        public void onPlayFromSearch(String q, Bundle extras) {
            commandArrived();
            event("playFromSearch", query(q), true);
        }
    };

    /** A new command replaces whatever error the car is showing. */
    private void commandArrived() {
        if (error == null && !needsApp) return;
        error = null;
        needsApp = false;
        refresh(false);
    }

    /** Paused or stopped while the car waits for what it asked: it isn't wanted any more. */
    private void cancelRequest() {
        if (!requesting) return;
        endRequest();
        changed();
    }

    /** Commands after which the player may start: the foreground service has to be started now. */
    private void mayPlay() {
        if (plugin != null) holdForeground(IDLE_FOREGROUND_MS);
    }

    private static JSObject query(@Nullable String q) {
        JSObject data = new JSObject();
        data.put("query", q == null ? "" : q);
        return data;
    }

    /** Runs a JS action handler, or keeps it for the WebView that is starting. */
    private void action(String name, @Nullable JSObject data) {
        JSObject d = data == null ? new JSObject() : data;
        long at = SystemClock.elapsedRealtime();
        MediaSessionPlugin p = plugin;
        if (p != null) {
            p.fireAction(name, d, at);
        } else if (pendingEvent != null && launching && !name.equals("pause") && !name.equals("stop")) {
            pendingActions.add(new PendingAction(name, d, at));
        } else {
            dropPendingEvent();
        }
    }

    /** A request to start playing something; kept for the app if it isn't running. */
    private void event(String name, JSObject data, boolean request) {
        MediaSessionPlugin p = plugin;
        if (p != null) {
            holdForeground(IDLE_FOREGROUND_MS);
            if (request) {
                startRequest();
                refresh(false);
            }
            p.fireEvent(name, data);
            return;
        }
        pendingEvent = name;
        pendingData = data;
        pendingAt = SystemClock.elapsedRealtime();
        pendingRequest = request;
        // Commands sent after the one it replaces were meant for that one.
        pendingActions.clear();
        main.removeCallbacks(dropPending);
        main.postDelayed(dropPending, PENDING_TTL_MS);
        if (MediaSessionPlugin.canLaunchFromBackground(this)) {
            // The permission doesn't cover starting the foreground service from
            // Android 15, and the WebView takes a while: start it now, inside the
            // command's grace period.
            holdForeground(LAUNCH_TIMEOUT_MS);
            // The launch time-out covers it until the WebView is up.
            endRequest();
            requesting = true;
            launchApp();
        } else {
            // Android won't let it start itself: the user has to open it.
            needsApp = true;
        }
        refresh(false);
    }

    // ── Browsing ────────────────────────────────────────────────────────────

    @Nullable
    @Override
    public BrowserRoot onGetRoot(@NonNull String clientPackageName, int clientUid, @Nullable Bundle rootHints) {
        // No playback resumption from the system media controls: it would need
        // the WebView without the user opening the app.
        if (rootHints != null && rootHints.getBoolean(BrowserRoot.EXTRA_RECENT)) return null;
        // Any root hands over the session; the library is only for those we know.
        if (!trusted(clientPackageName, clientUid)) return new BrowserRoot(EMPTY_ROOT_ID, null);
        Bundle extras = new Bundle();
        extras.putBoolean("android.media.browse.CONTENT_STYLE_SUPPORTED", true);
        extras.putInt("android.media.browse.CONTENT_STYLE_BROWSABLE_HINT", 2); // grid
        extras.putInt("android.media.browse.CONTENT_STYLE_PLAYABLE_HINT", 1); // list
        extras.putBoolean(MediaConstants.BROWSER_SERVICE_EXTRAS_KEY_SEARCH_SUPPORTED, true);
        return new BrowserRoot(ROOT_ID, extras);
    }

    /**
     * The list UAMP checks: us, the system, platform-signed apps (Bluetooth,
     * System UI), apps that may control any media session and the known ones.
     */
    private boolean trusted(String pkg, int uid) {
        String key = pkg + '|' + uid;
        Boolean known = clients.get(key);
        if (known != null) return known;
        PackageManager pm = getPackageManager();
        boolean ok = uid == Process.myUid()
                || uid == Process.SYSTEM_UID
                || TRUSTED_CALLERS.contains(pkg)
                || pm.checkSignatures(Process.SYSTEM_UID, uid) == PackageManager.SIGNATURE_MATCH
                || pm.checkPermission(Manifest.permission.MEDIA_CONTENT_CONTROL, pkg) == PackageManager.PERMISSION_GRANTED
                || NotificationManagerCompat.getEnabledListenerPackages(this).contains(pkg);
        clients.put(key, ok);
        return ok;
    }

    /** onGetRoot doesn't stop a client from asking for any list by id. */
    private boolean trustedCaller() {
        try {
            MediaSessionManager.RemoteUserInfo info = getCurrentBrowserInfo();
            return trusted(info.getPackageName(), info.getUid());
        } catch (IllegalStateException e) {
            return true;
        }
    }

    @Override
    public void onLoadChildren(@NonNull String parentId, @NonNull Result<List<MediaItem>> result) {
        if (EMPTY_ROOT_ID.equals(parentId) || !trustedCaller()) {
            result.sendResult(new ArrayList<>());
            return;
        }
        result.detach();
        String requestId = UUID.randomUUID().toString();
        BrowseRequest r = new BrowseRequest(parentId, null, result);
        browseRequests.put(requestId, r);
        MediaSessionPlugin p = plugin;
        if (p != null) {
            askJs(p, requestId, r);
        } else if (ROOT_ID.equals(parentId) || BrowseCache.get(this, parentId) != null) {
            answerFromCache(requestId);
        } else if (MediaSessionPlugin.canLaunchFromBackground(this)) {
            r.waiting = true;
            launchApp();
        } else {
            browseRequests.remove(requestId);
            staleParents.add(parentId);
            result.sendResult(openAppRow(R.string.open_app_to_browse, parentId));
        }
    }

    /** The search box in Android Auto; JS answers it like a browse request. */
    @Override
    public void onSearch(@NonNull String q, @Nullable Bundle extras, @NonNull Result<List<MediaItem>> result) {
        String query = q.trim();
        if (query.isEmpty() || !trustedCaller()) {
            result.sendResult(new ArrayList<>());
            return;
        }
        result.detach();
        String requestId = UUID.randomUUID().toString();
        BrowseRequest r = new BrowseRequest(null, query, result);
        browseRequests.put(requestId, r);
        MediaSessionPlugin p = plugin;
        if (p != null) askJs(p, requestId, r);
        else searchCache(requestId);
    }

    private void askJs(MediaSessionPlugin p, String requestId, BrowseRequest r) {
        JSObject data = new JSObject();
        data.put("requestId", requestId);
        if (r.parentId != null) {
            data.put("parentId", r.parentId);
            p.fireEvent("browse", data);
            main.postDelayed(() -> timedOut(requestId), BROWSE_TIMEOUT_MS);
        } else {
            data.put("query", r.query);
            p.fireEvent("search", data);
            main.postDelayed(() -> timedOut(requestId), SEARCH_TIMEOUT_MS);
        }
    }

    private void timedOut(String requestId) {
        BrowseRequest r = browseRequests.get(requestId);
        if (r == null) return;
        if (r.parentId != null) late.put(requestId, r);
        answerFromCache(requestId);
    }

    private void answer(String requestId, JSONArray items) {
        BrowseRequest r = browseRequests.remove(requestId);
        if (r != null) {
            if (r.parentId != null) {
                if (r.cacheable) BrowseCache.put(this, r.parentId, items);
                staleParents.remove(r.parentId);
            }
            r.result.sendResult(toMediaItems(items));
        } else {
            r = late.remove(requestId);
            if (r == null || r.parentId == null || !r.cacheable) return;
            // Too late for the car, which got the cached copy: keep this one and have it reload.
            BrowseCache.put(this, r.parentId, items);
            staleParents.remove(r.parentId);
            notifyChildrenChanged(r.parentId);
        }
        refreshStale();
    }

    /** The app answers again: the lists served from the cache meanwhile get reloaded. */
    private void refreshStale() {
        if (staleParents.isEmpty()) return;
        Set<String> asked = new HashSet<>();
        for (BrowseRequest r : browseRequests.values()) if (r.parentId != null) asked.add(r.parentId);
        for (String parentId : staleParents) if (!asked.contains(parentId)) notifyChildrenChanged(parentId);
        staleParents.clear();
    }

    private void answerFromCache(String requestId) {
        BrowseRequest r = browseRequests.get(requestId);
        if (r == null) return;
        if (r.parentId == null) {
            searchCache(requestId);
            return;
        }
        browseRequests.remove(requestId);
        staleParents.add(r.parentId);
        String json = BrowseCache.get(this, r.parentId);
        List<MediaItem> items = new ArrayList<>();
        if (json == null && ROOT_ID.equals(r.parentId)) {
            items = defaultRoot();
        } else if (json != null) {
            try {
                items = toMediaItems(new JSONArray(json));
            } catch (JSONException e) {
                Log.w(TAG, "bad cached browse result", e);
            }
        }
        r.result.sendResult(items);
    }

    /** Songs of the cached lists, for when JS can't answer. */
    private void searchCache(String requestId) {
        BrowseRequest r = browseRequests.get(requestId);
        if (r == null || r.query == null) return;
        Context app = getApplicationContext();
        String query = r.query;
        io.execute(() -> {
            JSONArray hits;
            try {
                hits = BrowseCache.search(app, query, MAX_SEARCH);
            } catch (RuntimeException e) {
                Log.w(TAG, "cache search", e);
                hits = new JSONArray();
            }
            JSONArray found = hits;
            main.post(() -> searchDone(requestId, found));
        });
    }

    private void searchDone(String requestId, JSONArray hits) {
        BrowseRequest r = browseRequests.get(requestId);
        if (r == null || r.waiting) return;
        MediaSessionPlugin p = plugin;
        if (hits.length() > 0) {
            browseRequests.remove(requestId);
            r.result.sendResult(toMediaItems(hits));
        } else if (p != null) {
            browseRequests.remove(requestId);
            r.result.sendResult(new ArrayList<>());
        } else if (MediaSessionPlugin.canLaunchFromBackground(this)) {
            r.waiting = true;
            launchApp();
        } else {
            browseRequests.remove(requestId);
            r.result.sendResult(openAppRow(R.string.open_app_to_search, null));
        }
    }

    /** The app has never sent a tree: at least Home and Library, as it builds them. */
    private List<MediaItem> defaultRoot() {
        List<MediaItem> out = new ArrayList<>();
        out.add(tab("home", R.string.browse_home, "home"));
        out.add(tab("library", R.string.browse_library, "library"));
        return out;
    }

    private List<MediaItem> openAppRow(int text, @Nullable String parentId) {
        List<MediaItem> out = new ArrayList<>();
        out.add(new MediaItem(new MediaDescriptionCompat.Builder()
                .setMediaId(parentId == null ? OPEN_APP_ID : OPEN_APP_ID + '|' + parentId)
                .setTitle(getString(text))
                .build(), MediaItem.FLAG_PLAYABLE));
        return out;
    }

    private MediaItem tab(String id, int title, String icon) {
        return new MediaItem(new MediaDescriptionCompat.Builder()
                .setMediaId(id)
                .setTitle(getString(title))
                .setIconUri(ArtworkProvider.iconUri(this, icon))
                .build(), MediaItem.FLAG_BROWSABLE);
    }

    private List<MediaItem> toMediaItems(JSONArray items) {
        List<MediaItem> out = new ArrayList<>();
        for (int i = 0; i < items.length() && out.size() < MAX_ITEMS; i++) {
            JSONObject item = items.optJSONObject(i);
            if (item == null || item.optString("id").isEmpty()) continue;
            MediaDescriptionCompat.Builder d = new MediaDescriptionCompat.Builder()
                    .setMediaId(item.optString("id"))
                    .setTitle(item.optString("title"));
            String subtitle = item.optString("subtitle");
            if (!subtitle.isEmpty()) d.setSubtitle(subtitle);
            Uri icon = ArtworkProvider.iconUri(this, item.optString("icon"));
            List<String> art = strings(item.optJSONArray("art"));
            if (icon != null) d.setIconUri(icon);
            else if (!art.isEmpty()) d.setIconUri(ArtworkProvider.uriFor(this, art));
            Bundle extras = styleHints(item);
            if (!extras.isEmpty()) d.setExtras(extras);
            int flags = item.optBoolean("playable") ? MediaItem.FLAG_PLAYABLE : MediaItem.FLAG_BROWSABLE;
            out.add(new MediaItem(d.build(), flags));
        }
        return out;
    }

    /** Section header, how the item is drawn and how its children are. */
    private static Bundle styleHints(JSONObject item) {
        Bundle extras = new Bundle();
        String group = item.optString("group");
        if (!group.isEmpty()) {
            extras.putString(MediaConstants.DESCRIPTION_EXTRAS_KEY_CONTENT_STYLE_GROUP_TITLE, group);
        }
        int style = contentStyle(item.optString("style"));
        if (style != 0) extras.putInt(MediaConstants.DESCRIPTION_EXTRAS_KEY_CONTENT_STYLE_SINGLE_ITEM, style);
        String children = item.optString("children");
        if (children.equals("list") || children.equals("grid")) {
            extras.putInt(MediaConstants.DESCRIPTION_EXTRAS_KEY_CONTENT_STYLE_BROWSABLE, contentStyle(children));
            extras.putInt(MediaConstants.DESCRIPTION_EXTRAS_KEY_CONTENT_STYLE_PLAYABLE, contentStyle(children));
        }
        return extras;
    }

    private static int contentStyle(String name) {
        switch (name) {
            case "list": return MediaConstants.DESCRIPTION_EXTRAS_VALUE_CONTENT_STYLE_LIST_ITEM;
            case "grid": return MediaConstants.DESCRIPTION_EXTRAS_VALUE_CONTENT_STYLE_GRID_ITEM;
            case "category": return MediaConstants.DESCRIPTION_EXTRAS_VALUE_CONTENT_STYLE_CATEGORY_LIST_ITEM;
            default: return 0;
        }
    }

    static List<String> strings(@Nullable JSONArray array) {
        List<String> out = new ArrayList<>();
        if (array == null) return out;
        for (int i = 0; i < array.length(); i++) {
            String s = array.optString(i);
            if (!s.isEmpty()) out.add(s);
        }
        return out;
    }
}
