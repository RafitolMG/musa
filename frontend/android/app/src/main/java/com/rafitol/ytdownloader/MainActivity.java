package com.rafitol.ytdownloader;

import android.content.Intent;
import android.content.res.Configuration;
import android.os.Bundle;

import androidx.annotation.Nullable;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.PluginHandle;
import com.rafitol.ytdownloader.media.MediaSessionPlugin;

public class MainActivity extends BridgeActivity {
    /** BridgeActivity also calls onNewIntent from onCreate, with the launch intent. */
    private boolean created;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Must be registered before the bridge starts.
        registerPlugin(FileSaverPlugin.class);
        registerPlugin(MediaSessionPlugin.class);
        registerPlugin(AppUpdaterPlugin.class);
        registerPlugin(VideoScreenPlugin.class);
        super.onCreate(savedInstanceState);
        created = true;
        // A restored activity gets its first intent again: only a fresh start counts.
        if (savedInstanceState == null) stayBehind(getIntent());
    }

    /** Started by Android Auto into a task that was still in recents. */
    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (created) stayBehind(intent);
    }

    /** Home or recents with a video playing: it goes on in a small window. */
    @Override
    protected void onUserLeaveHint() {
        super.onUserLeaveHint();
        VideoScreenPlugin video = videoScreen();
        if (video != null) video.userLeaving();
    }

    @Override
    public void onPictureInPictureModeChanged(boolean active, Configuration newConfig) {
        super.onPictureInPictureModeChanged(active, newConfig);
        VideoScreenPlugin video = videoScreen();
        if (video != null) video.pipChanged(active);
    }

    @Nullable
    private VideoScreenPlugin videoScreen() {
        PluginHandle handle = getBridge() == null ? null : getBridge().getPlugin("VideoScreen");
        return handle == null ? null : (VideoScreenPlugin) handle.getInstance();
    }

    /** Started by Android Auto so the WebView can play: stay out of sight. */
    private void stayBehind(Intent intent) {
        if (intent == null || (intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return;
        if (intent.getBooleanExtra(MediaSessionPlugin.EXTRA_BACKGROUND, false)) moveTaskToBack(true);
    }
}
