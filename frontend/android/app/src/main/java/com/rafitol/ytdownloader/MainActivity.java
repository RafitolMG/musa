package com.rafitol.ytdownloader;

import android.content.Intent;
import android.os.Bundle;

import com.getcapacitor.BridgeActivity;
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

    /** Started by Android Auto so the WebView can play: stay out of sight. */
    private void stayBehind(Intent intent) {
        if (intent == null || (intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return;
        if (intent.getBooleanExtra(MediaSessionPlugin.EXTRA_BACKGROUND, false)) moveTaskToBack(true);
    }
}
