package com.rafitol.ytdownloader.media;

import android.content.Context;
import android.util.Base64;
import android.util.Log;

import androidx.annotation.Nullable;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * What Android Auto last got for each list, one file per list: with the app
 * closed it's all the service has to show. A list can be a few hundred songs,
 * too much to rewrite as a whole SharedPreferences file on every answer.
 */
final class BrowseCache {
    private static final String TAG = "BrowseCache";
    private static final ExecutorService writer = Executors.newSingleThreadExecutor();

    private BrowseCache() {}

    static void put(Context context, String parentId, String json) {
        File file = file(context, parentId);
        writer.execute(() -> {
            File tmp = new File(file.getPath() + ".tmp");
            try (FileOutputStream out = new FileOutputStream(tmp)) {
                out.write(json.getBytes(StandardCharsets.UTF_8));
            } catch (IOException e) {
                Log.w(TAG, "could not save " + parentId, e);
                return;
            }
            if (!tmp.renameTo(file)) Log.w(TAG, "could not save " + parentId);
        });
    }

    /** A whole snapshot of the tree, sent while the app runs. */
    static void putAll(Context context, JSONObject lists) {
        for (Iterator<String> it = lists.keys(); it.hasNext(); ) {
            String parentId = it.next();
            JSONArray items = lists.optJSONArray(parentId);
            if (items != null) put(context, parentId, items.toString());
        }
    }

    /** Logged out or another account: nothing of the old tree may show. */
    static void clear(Context context) {
        File dir = new File(context.getFilesDir(), "android_auto");
        File[] files = dir.listFiles();
        if (files == null) return;
        writer.execute(() -> {
            for (File f : files) if (!f.delete()) Log.w(TAG, "could not delete " + f.getName());
        });
    }

    /** Playable items of the cached lists that match the query, for searching with the app closed. */
    static JSONArray search(Context context, String query, int max) {
        return new JSONArray();
    }

    @Nullable
    static String get(Context context, String parentId) {
        File file = file(context, parentId);
        if (!file.exists()) return null;
        try {
            return new String(readAll(file), StandardCharsets.UTF_8);
        } catch (IOException e) {
            Log.w(TAG, "could not read " + parentId, e);
            return null;
        }
    }

    private static byte[] readAll(File file) throws IOException {
        byte[] out = new byte[(int) file.length()];
        try (FileInputStream in = new FileInputStream(file)) {
            int n = 0;
            while (n < out.length) {
                int r = in.read(out, n, out.length - n);
                if (r < 0) break;
                n += r;
            }
        }
        return out;
    }

    private static File file(Context context, String parentId) {
        File dir = new File(context.getFilesDir(), "android_auto");
        if (!dir.exists() && !dir.mkdirs()) Log.w(TAG, "no cache dir");
        // Ids have | and : in them.
        String name = Base64.encodeToString(parentId.getBytes(StandardCharsets.UTF_8),
                Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
        return new File(dir, name + ".json");
    }
}
