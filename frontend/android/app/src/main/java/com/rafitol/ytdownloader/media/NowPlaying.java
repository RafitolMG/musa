package com.rafitol.ytdownloader.media;

import android.graphics.Bitmap;
import android.os.SystemClock;
import android.support.v4.media.session.MediaSessionCompat;
import android.support.v4.media.session.PlaybackStateCompat;

import java.util.Collections;
import java.util.List;

/**
 * What the WebView player last reported. Process-wide so that PlaybackService
 * picks it up whenever it starts, whether the player or Android Auto started it.
 * Only touched on the main thread.
 */
final class NowPlaying {
    static String title = "";
    static String artist = "";
    static String album = "";
    static Bitmap artwork;
    static long durationMs;
    static long positionMs;
    /** When positionMs was true (elapsedRealtime); controllers extrapolate from it while playing. */
    static long positionAt = SystemClock.elapsedRealtime();
    static float speed = 1f;
    static int state = PlaybackStateCompat.STATE_NONE;
    static List<MediaSessionCompat.QueueItem> queue = Collections.emptyList();
    static long activeQueueId = MediaSessionCompat.QueueItem.UNKNOWN_ID;

    static boolean isActive() {
        return state == PlaybackStateCompat.STATE_PLAYING
                || state == PlaybackStateCompat.STATE_PAUSED
                || state == PlaybackStateCompat.STATE_BUFFERING;
    }

    /** The user wants it to sound: playing, or waiting for the audio. */
    static boolean wantsAudio() {
        return state == PlaybackStateCompat.STATE_PLAYING || state == PlaybackStateCompat.STATE_BUFFERING;
    }

    static long positionNow(long now) {
        if (state != PlaybackStateCompat.STATE_PLAYING) return positionMs;
        long pos = positionMs + (long) ((now - positionAt) * speed);
        return durationMs > 0 ? Math.min(pos, durationMs) : pos;
    }

    /** Brings the position up to now, before the state changes and stops it advancing. */
    static void rebase(long now) {
        positionMs = positionNow(now);
        positionAt = now;
    }

    private NowPlaying() {}
}
