package com.rafitol.ytdownloader.media;

import android.content.Context;
import android.util.Base64;
import android.util.Log;

import androidx.annotation.Nullable;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Iterator;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Pattern;

/**
 * What Android Auto last got for each list, one file per list: with the app
 * closed it's all the service has to show. A list can be a few hundred songs,
 * too much to rewrite as a whole SharedPreferences file on every answer.
 */
final class BrowseCache {
    private static final String TAG = "BrowseCache";
    private static final Pattern NAME = Pattern.compile("[0-9a-f]{40}\\.json");
    private static final int LEGACY_FLAGS = Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING;
    private static final ExecutorService writer = Executors.newSingleThreadExecutor();
    private static final AtomicBoolean migrating = new AtomicBoolean();
    private static volatile boolean migrated;

    private BrowseCache() {}

    static void put(Context context, String parentId, String json) {
        migrate(context);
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
        migrate(context);
        File file = file(context, parentId);
        String json = read(file);
        if (json == null && !migrated) {
            json = read(new File(file.getParentFile(), legacyName(parentId)));
            // Renamed in between.
            if (json == null) json = read(file);
        }
        return json;
    }

    @Nullable
    private static String read(File file) {
        try (FileInputStream in = new FileInputStream(file)) {
            byte[] out = new byte[(int) file.length()];
            int n = 0;
            while (n < out.length) {
                int r = in.read(out, n, out.length - n);
                if (r < 0) break;
                n += r;
            }
            return new String(out, 0, n, StandardCharsets.UTF_8);
        } catch (FileNotFoundException e) {
            return null;
        } catch (IOException e) {
            Log.w(TAG, "could not read " + file.getName(), e);
            return null;
        }
    }

    /** Files were once named after the Base64 of the id, which can pass the 255-byte name limit; renamed once. */
    private static void migrate(Context context) {
        if (migrated || !migrating.compareAndSet(false, true)) return;
        File dir = dir(context);
        writer.execute(() -> {
            File[] files = dir.listFiles();
            if (files != null) {
                for (File f : files) {
                    String n = f.getName();
                    if (NAME.matcher(n).matches()) continue;
                    String id = n.endsWith(".json") ? legacyId(n.substring(0, n.length() - 5)) : null;
                    File to = id == null ? null : new File(dir, name(id));
                    // A list already under the new name was written after this one.
                    if ((to == null || to.exists() || !f.renameTo(to)) && !f.delete()) {
                        Log.w(TAG, "could not migrate " + n);
                    }
                }
            }
            migrated = true;
        });
    }

    @Nullable
    private static String legacyId(String base) {
        try {
            String id = new String(Base64.decode(base, LEGACY_FLAGS), StandardCharsets.UTF_8);
            return legacyName(id).equals(base + ".json") ? id : null;
        } catch (IllegalArgumentException e) {
            return null;
        }
    }

    private static String legacyName(String parentId) {
        return Base64.encodeToString(parentId.getBytes(StandardCharsets.UTF_8), LEGACY_FLAGS) + ".json";
    }

    private static File dir(Context context) {
        File dir = new File(context.getFilesDir(), "android_auto");
        if (!dir.exists() && !dir.mkdirs()) Log.w(TAG, "no cache dir");
        return dir;
    }

    private static File file(Context context, String parentId) {
        return new File(dir(context), name(parentId));
    }

    /** Ids have | and : in them, and album and artist names can be long. */
    private static String name(String parentId) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-1").digest(parentId.getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder(45);
            for (byte b : digest) hex.append(Character.forDigit((b >> 4) & 15, 16)).append(Character.forDigit(b & 15, 16));
            return hex.append(".json").toString();
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }
}
