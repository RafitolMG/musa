package com.rafitol.ytdownloader.media;

import android.content.Context;
import android.os.Process;
import android.util.Base64;
import android.util.Log;

import androidx.annotation.Nullable;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.text.Normalizer;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Pattern;

/**
 * What Android Auto last got for each list, one file per list: with the app
 * closed it's all the service has to show. A list can be a few hundred songs,
 * too much to rewrite as a whole SharedPreferences file on every answer.
 *
 * Writes go to one background thread; until a write lands, reads get it from
 * memory.
 */
final class BrowseCache {
    private static final String TAG = "BrowseCache";
    private static final String DIR = "android_auto";
    private static final Pattern NAME = Pattern.compile("[0-9a-f]{40}\\.json");
    private static final int LEGACY_FLAGS = Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING;
    private static final Pattern MARKS = Pattern.compile("\\p{M}+");
    /** Lists out of the snapshot (Explore, a playlist opened from it) stay this long after the car last opened them. */
    private static final long LIVE_KEEP_MS = 7L * 24 * 60 * 60 * 1000;
    /** Files written by a snapshot carry this date, so pruning tells them from what the car opened live. */
    private static final long SNAPSHOT_DATE = 24L * 60 * 60 * 1000;

    private static final ExecutorService writer = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(() -> {
            Process.setThreadPriority(Process.THREAD_PRIORITY_BACKGROUND);
            r.run();
        }, "BrowseCache");
        t.setDaemon(true);
        return t;
    });
    private static final Object lock = new Object();
    private static final Map<String, Pending> pending = new ConcurrentHashMap<>();
    private static final AtomicInteger clearing = new AtomicInteger();
    private static final AtomicBoolean migrating = new AtomicBoolean();
    private static volatile boolean migrated;

    /** A list on its way to disk. */
    private static final class Pending {
        final Object json; // String or JSONArray, serialized on the writer
        final boolean live;

        Pending(Object json, boolean live) {
            this.json = json;
            this.live = live;
        }

        String text() {
            return json.toString();
        }
    }

    private BrowseCache() {}

    static void put(Context context, String parentId, String json) {
        enqueue(context, parentId, new Pending(json, true));
    }

    /** Same, serialized off the caller's thread; the array mustn't change afterwards. */
    static void put(Context context, String parentId, JSONArray items) {
        enqueue(context, parentId, new Pending(items, true));
    }

    private static void enqueue(Context context, String parentId, Pending p) {
        Context app = app(context);
        synchronized (lock) {
            migrate(app);
            pending.put(parentId, p);
            writer.execute(() -> flush(app, parentId, p));
        }
    }

    /**
     * A whole snapshot of the tree, sent while the app runs. Lists that aren't
     * in it any more go, except what the car opened live in the last few days
     * and lists of the tree the app couldn't load this time (it keeps showing
     * the old copy of those).
     */
    static void putAll(Context context, JSONObject lists) {
        Context app = app(context);
        Map<String, Pending> mine = new HashMap<>();
        synchronized (lock) {
            migrate(app);
            for (Iterator<String> it = lists.keys(); it.hasNext(); ) {
                String parentId = it.next();
                JSONArray items = lists.optJSONArray(parentId);
                if (items == null) continue;
                Pending p = new Pending(items, false);
                pending.put(parentId, p);
                mine.put(parentId, p);
            }
            if (mine.isEmpty()) return;
            writer.execute(() -> {
                for (Map.Entry<String, Pending> e : mine.entrySet()) flush(app, e.getKey(), e.getValue());
                prune(app, mine);
            });
        }
    }

    /** Logged out or another account: nothing of the old tree may show, not even what's still being written. */
    static void clear(Context context) {
        Context app = app(context);
        synchronized (lock) {
            migrate(app);
            clearing.incrementAndGet();
            pending.clear();
            writer.execute(() -> {
                try {
                    File[] files = dir(app).listFiles();
                    if (files != null) {
                        for (File f : files) if (!f.delete()) Log.w(TAG, "could not delete " + f.getName());
                    }
                } finally {
                    clearing.decrementAndGet();
                }
            });
        }
    }

    @Nullable
    static String get(Context context, String parentId) {
        Pending p = pending.get(parentId);
        if (p != null) return p.text();
        if (clearing.get() > 0) return null;
        Context app = app(context);
        migrate(app);
        File dir = dir(app);
        File file = new File(dir, name(parentId));
        String json = read(file);
        if (json == null && !migrated) {
            json = read(new File(dir, legacyName(parentId)));
            // Renamed in between.
            if (json == null) json = read(file);
        }
        return json;
    }

    /**
     * Playable items of the cached lists whose title or subtitle has every
     * word of the query, ignoring case and accents, each song once, for
     * searching with the app closed. Reads every list: not on the main thread.
     */
    static JSONArray search(Context context, String query, int max) {
        JSONArray out = new JSONArray();
        String q = fold(query).trim();
        if (q.isEmpty() || max <= 0) return out;
        String[] words = q.split("\\s+");
        Context app = app(context);
        migrate(app);

        List<String> texts = new ArrayList<>();
        Set<String> inMemory = new HashSet<>();
        for (Map.Entry<String, Pending> e : pending.entrySet()) {
            String json = e.getValue().text();
            if (json != null) texts.add(json);
            inMemory.add(name(e.getKey()));
        }
        File[] files = clearing.get() > 0 ? null : dir(app).listFiles();
        if (files != null) {
            for (File f : files) {
                String n = f.getName();
                if (!n.endsWith(".json") || inMemory.contains(n)) continue;
                String json = read(f);
                if (json != null) texts.add(json);
            }
        }

        Map<String, Hit> best = new HashMap<>();
        for (String json : texts) {
            JSONArray items;
            try {
                items = new JSONArray(json);
            } catch (JSONException e) {
                continue;
            }
            for (int i = 0; i < items.length(); i++) {
                JSONObject item = items.optJSONObject(i);
                if (item == null || !item.optBoolean("playable")) continue;
                // track|<list>|<index>|<video_id>
                String[] parts = item.optString("id").split("\\|", -1);
                if (parts.length != 4 || !parts[0].equals("track") || parts[3].isEmpty()) continue;
                String title = fold(item.optString("title"));
                String subtitle = fold(item.optString("subtitle"));
                String both = title + " " + subtitle;
                boolean all = true;
                for (String w : words) {
                    if (!both.contains(w)) {
                        all = false;
                        break;
                    }
                }
                if (!all) continue;
                Hit hit = new Hit(item, (title.contains(q) ? 0 : 100) + listRank(parts[1]), i);
                Hit seen = best.get(parts[3]);
                if (seen == null || hit.compareTo(seen) < 0) best.put(parts[3], hit);
            }
        }
        List<Hit> hits = new ArrayList<>(best.values());
        Collections.sort(hits);
        for (int i = 0; i < hits.size() && i < max; i++) out.put(hits.get(i).toCarItem());
        return out;
    }

    private static final class Hit implements Comparable<Hit> {
        final JSONObject item;
        final int rank;
        final int index;

        Hit(JSONObject item, int rank, int index) {
            this.item = item;
            this.rank = rank;
            this.index = index;
        }

        @Override
        public int compareTo(Hit o) {
            return rank != o.rank ? Integer.compare(rank, o.rank) : Integer.compare(index, o.index);
        }

        JSONObject toCarItem() {
            JSONObject out = new JSONObject();
            try {
                out.put("id", item.optString("id"));
                out.put("title", item.optString("title"));
                String subtitle = item.optString("subtitle");
                if (!subtitle.isEmpty()) out.put("subtitle", subtitle);
                JSONArray art = item.optJSONArray("art");
                if (art != null && art.length() > 0) out.put("art", art);
                out.put("playable", true);
            } catch (JSONException ignored) {
                // Only string and boolean values.
            }
            return out;
        }
    }

    /** The library first, then the user's own lists, then the rest. */
    private static int listRank(String list) {
        if (list.equals("liked")) return 0;
        if (list.equals("songs")) return 1;
        if (list.startsWith("off:")) return 2;
        if (list.startsWith("pl:")) return 3;
        if (list.startsWith("alb:") || list.startsWith("art:")) return 4;
        if (list.equals("recent") || list.equals("top")) return 5;
        return 6;
    }

    private static String fold(String s) {
        return MARKS.matcher(Normalizer.normalize(s, Normalizer.Form.NFD)).replaceAll("").toLowerCase(Locale.ROOT);
    }

    // ── On the writer ───────────────────────────────────────────────────────

    private static void flush(Context app, String parentId, Pending p) {
        // Superseded, or cleared since.
        if (pending.get(parentId) != p) return;
        write(dir(app), parentId, p);
        pending.remove(parentId, p);
    }

    private static void write(File dir, String parentId, Pending p) {
        File file = new File(dir, name(parentId));
        String text = p.text();
        if (text == null) return; // JSONArray.toString() on a value it can't write
        File tmp = new File(file.getPath() + ".tmp");
        try (FileOutputStream out = new FileOutputStream(tmp)) {
            out.write(text.getBytes(StandardCharsets.UTF_8));
        } catch (IOException e) {
            Log.w(TAG, "could not save " + parentId, e);
            //noinspection ResultOfMethodCallIgnored
            tmp.delete();
            return;
        }
        if (!p.live && !tmp.setLastModified(SNAPSHOT_DATE)) Log.w(TAG, "could not date " + parentId);
        if (!tmp.renameTo(file)) Log.w(TAG, "could not save " + parentId);
    }

    private static void prune(Context app, Map<String, Pending> snapshot) {
        File dir = dir(app);
        File[] files = dir.listFiles();
        if (files == null) return;
        Set<String> keep = new HashSet<>();
        Set<String> seen = new HashSet<>(snapshot.keySet());
        ArrayDeque<JSONArray> walk = new ArrayDeque<>();
        for (Map.Entry<String, Pending> e : snapshot.entrySet()) {
            keep.add(name(e.getKey()));
            walk.add((JSONArray) e.getValue().json);
        }
        while (!walk.isEmpty()) {
            JSONArray items = walk.poll();
            for (int i = 0; i < items.length(); i++) {
                JSONObject item = items.optJSONObject(i);
                if (item == null || item.optBoolean("playable")) continue;
                String id = item.optString("id");
                if (id.isEmpty() || !seen.add(id)) continue;
                // In the tree but not in this snapshot: it failed to load and the old copy stands in.
                File f = new File(dir, name(id));
                if (!fromSnapshot(f)) continue;
                keep.add(f.getName());
                String json = read(f);
                if (json == null) continue;
                try {
                    walk.add(new JSONArray(json));
                } catch (JSONException ignored) {
                    // Kept as it is; nothing under it.
                }
            }
        }
        long cutoff = System.currentTimeMillis() - LIVE_KEEP_MS;
        for (File f : files) {
            String n = f.getName();
            // Only this thread writes, so a temporary file here was left by a crash.
            boolean gone = n.endsWith(".tmp") || (!keep.contains(n) && f.lastModified() < cutoff);
            if (gone && !f.delete()) Log.w(TAG, "could not delete " + n);
        }
    }

    private static boolean fromSnapshot(File f) {
        long date = f.lastModified();
        return date > 0 && date <= SNAPSHOT_DATE;
    }

    /** Files were once named after the Base64 of the id, which can pass the 255-byte name limit; renamed once. */
    private static void migrate(Context app) {
        if (migrated || !migrating.compareAndSet(false, true)) return;
        writer.execute(() -> {
            File dir = dir(app);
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

    // ── Files ───────────────────────────────────────────────────────────────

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

    private static Context app(Context context) {
        Context app = context.getApplicationContext();
        return app != null ? app : context;
    }

    private static File dir(Context app) {
        File dir = new File(app.getFilesDir(), DIR);
        if (!dir.exists() && !dir.mkdirs()) Log.w(TAG, "no cache dir");
        return dir;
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
