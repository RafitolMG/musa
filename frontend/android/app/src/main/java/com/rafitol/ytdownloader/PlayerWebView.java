package com.rafitol.ytdownloader;

import android.content.Context;
import android.util.AttributeSet;

import com.getcapacitor.CapacitorWebView;

/**
 * The bridge's WebView (res/layout/capacitor_bridge_layout_main.xml), which
 * can be told to carry on as if its window were showing. Chromium pauses a
 * video with sound as soon as the page is hidden, by the home button or the
 * screen going off; while a video plays, VideoScreenPlugin keeps the page
 * shown so it goes on. Nothing is drawn meanwhile, but the page isn't
 * throttled or frozen either, so it is only on while a video plays.
 */
public class PlayerWebView extends CapacitorWebView {
    private boolean keepShown;
    /** What was last dispatched to it: by the window, or by MediaSessionPlugin waking the page. */
    private int dispatched = VISIBLE;

    public PlayerWebView(Context context, AttributeSet attrs) {
        super(context, attrs);
    }

    @Override
    protected void onWindowVisibilityChanged(int visibility) {
        dispatched = visibility;
        super.onWindowVisibilityChanged(keepShown ? VISIBLE : visibility);
    }

    /** Main thread. */
    void setKeepShown(boolean on) {
        if (on == keepShown) return;
        keepShown = on;
        super.onWindowVisibilityChanged(on ? VISIBLE : dispatched);
    }
}
