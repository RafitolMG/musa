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
import java.util.LinkedHashMap;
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
    /** A list no longer reachable from the root stays this long after it was last written. */
    private static final long KEEP_MS = 7L * 24 * 60 * 60 * 1000;
    private static final String ROOT = "root";
    /** What the service shows for the root before the app has ever sent one. */
    private static final String[] DEFAULT_ROOT = { "home", "library" };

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

        Pending(Object json) {
            this.json = json;
        }

        String text() {
            return json.toString();
        }
    }

    private BrowseCache() {}

    static void put(Context context, String parentId, String json) {
        enqueue(context, parentId, new Pending(json));
    }

    /** Same, serialized off the caller's thread; the array mustn't change afterwards. */
    static void put(Context context, String parentId, JSONArray items) {
        enqueue(context, parentId, new Pending(items));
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
     * A snapshot of the tree, sent while the app runs. It leaves out lists that
     * failed or were built without signal, and never has Explore's, so only
     * lists no longer reachable from the root go, and only once they're a few
     * days old.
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
                Pending p = new Pending(items);
                pending.put(parentId, p);
                mine.put(parentId, p);
            }
            if (mine.isEmpty()) return;
            writer.execute(() -> {
                for (Map.Entry<String, Pending> e : mine.entrySet()) flush(app, e.getKey(), e.getValue());
                prune(app, mine);
                // The first screen in the car.
                Pending home = mine.get("home");
                if (home != null) ArtworkProvider.prefetch(app, (JSONArray) home.json);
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
     * Playable items of the cached tree whose title or subtitle has every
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

        Map<String, Hit> best = new HashMap<>();
        for (JSONArray items : reachable(dir(app), Collections.emptyMap()).values()) {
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
        if (!tmp.renameTo(file)) Log.w(TAG, "could not save " + parentId);
    }

    private static void prune(Context app, Map<String, Pending> snapshot) {
        File dir = dir(app);
        File[] files = dir.listFiles();
        if (files == null) return;
        Map<String, JSONArray> fresh = new HashMap<>();
        for (Map.Entry<String, Pending> e : snapshot.entrySet()) fresh.put(e.getKey(), (JSONArray) e.getValue().json);
        Map<String, JSONArray> tree = reachable(dir, fresh);
        if (!tree.containsKey(ROOT)) return;
        Set<String> keep = new HashSet<>();
        for (String id : tree.keySet()) keep.add(name(id));
        long cutoff = System.currentTimeMillis() - KEEP_MS;
        for (File f : files) {
            String n = f.getName();
            // Only this thread writes, so a temporary file here was left by a crash.
            boolean gone = n.endsWith(".tmp") || (!keep.contains(n) && f.lastModified() < cutoff);
            if (gone && !f.delete()) Log.w(TAG, "could not delete " + n);
        }
    }

    /**
     * The lists reachable from the root through browsable items, with their
     * items: from {@code fresh} if there, else what's cached.
     */
    private static Map<String, JSONArray> reachable(File dir, Map<String, JSONArray> fresh) {
        Map<String, JSONArray> out = new LinkedHashMap<>();
        Set<String> seen = new HashSet<>();
        ArrayDeque<String> todo = new ArrayDeque<>();
        seen.add(ROOT);
        todo.add(ROOT);
        while (!todo.isEmpty()) {
            String id = todo.poll();
            JSONArray items = fresh.get(id);
            if (items == null) items = cached(dir, id);
            if (items == null) {
                if (id.equals(ROOT)) {
                    for (String tab : DEFAULT_ROOT) if (seen.add(tab)) todo.add(tab);
                }
                continue;
            }
            out.put(id, items);
            for (int i = 0; i < items.length(); i++) {
                JSONObject item = items.optJSONObject(i);
                if (item == null || item.optBoolean("playable")) continue;
                String child = item.optString("id");
                if (!child.isEmpty() && seen.add(child)) todo.add(child);
            }
        }
        return out;
    }

    @Nullable
    private static JSONArray cached(File dir, String parentId) {
        Pending p = pending.get(parentId);
        String json;
        if (p != null) {
            json = p.text();
        } else if (clearing.get() > 0) {
            return null;
        } else {
            json = read(new File(dir, name(parentId)));
            if (json == null && !migrated) json = read(new File(dir, legacyName(parentId)));
        }
        if (json == null) return null;
        try {
            return new JSONArray(json);
        } catch (JSONException e) {
            return null;
        }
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
