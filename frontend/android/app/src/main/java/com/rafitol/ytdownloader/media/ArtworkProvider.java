package com.rafitol.ytdownloader.media;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Rect;
import android.graphics.drawable.Drawable;
import android.net.Uri;
import android.os.CancellationSignal;
import android.os.OperationCanceledException;
import android.os.ParcelFileDescriptor;
import android.os.SystemClock;
import android.util.Base64;
import android.util.Log;

import androidx.annotation.DrawableRes;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.core.content.ContextCompat;

import com.rafitol.ytdownloader.R;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CancellationException;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Future;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.Semaphore;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/**
 * Cover art for Android Auto's lists. It only accepts content:// URIs, so each
 * cover (or 2×2 collage of four) gets one here; the image is fetched, cropped
 * square and cached the first time it is opened.
 *
 * A cover's URI carries its URLs, so it still works after the process
 * restarts, and is named by a hash of them keyed per install: other apps can't
 * have it fetch anything, nor tell which covers are here from URLs they guess.
 *
 * It also serves the built-in icons (tabs, library rows) as white PNGs drawn
 * from their vector drawables: a content:// image is what Android Auto is known
 * to load here, and it tints them by their alpha.
 */
public class ArtworkProvider extends ContentProvider {
    private static final String TAG = "ArtworkProvider";
    private static final int SIZE = 480;
    private static final int ICON_SIZE = 192;
    private static final int MAX_CACHED = 600;
    private static final int MAX_BYTES = 8 * 1024 * 1024;
    /** For all of one cover's downloads, from when its render starts. */
    private static final long RENDER_MS = 6_000;
    /** For one request, waiting its turn included. */
    private static final long WAIT_MS = 8_000;
    /** A cover that failed, or only came in part, isn't tried again for this long. */
    private static final long RETRY_MS = 60_000;
    /** Serving a cover dates it, for pruning by use, this often at most. */
    private static final long TOUCH_MS = 60 * 60_000;
    /** Covers drawn ahead per snapshot, at most. */
    private static final int PREFETCH = 60;
    /** Binder threads that may wait for downloads; the rest stay free for the session's calls. */
    private static final int MAX_WAITING = 8;
    private static final String DIR = "android-auto-covers";
    /** Named by a plain hash of the URLs. */
    private static final String OLD_DIR = "android-auto-art";
    private static final int B64 = Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING;
    private static final String LOCAL_PREFIX = "https://localhost/_capacitor_file_";
    private static final String PART = ".part.jpg";
    private static final Pattern NAME = Pattern.compile("[0-9a-f]{40}\\.jpg");
    private static final Pattern ICON = Pattern.compile("icon-([a-z]+)\\.png");

    private static final Set<String> iconsDrawn = ConcurrentHashMap.newKeySet();
    /** Renders queued or running, by key, so a cover asked for twice is fetched once. Also their lock. */
    private static final Map<String, Job> jobs = new HashMap<>();
    private static final Map<String, Long> failedAt = new ConcurrentHashMap<>();
    private static final Semaphore waiting = new Semaphore(MAX_WAITING);
    private static final AtomicInteger saves = new AtomicInteger();
    private static final AtomicBoolean pruning = new AtomicBoolean();
    private static final int RENDERS = 4;
    private static final ThreadPoolExecutor renders = pool("ArtworkRender", RENDERS);
    private static final ThreadPoolExecutor downloads = pool("ArtworkDownload", RENDERS * 4);
    private static final ThreadPoolExecutor prefetcher = pool("ArtworkPrefetch", 1);
    private static final Object macLock = new Object();
    private static Mac mac; // guarded by macLock

    static Uri uriFor(Context context, List<String> urls) {
        String joined = String.join("\n", urls);
        return new Uri.Builder()
                .scheme("content")
                .authority(context.getPackageName() + ".artwork")
                .appendPath(key(context, joined) + ".jpg")
                .appendQueryParameter("u", Base64.encodeToString(joined.getBytes(StandardCharsets.UTF_8), B64))
                .build();
    }

    /**
     * Draws a list's covers ahead of the car asking for them, one at a time,
     * so they show at once, signal or not. Only once Android Auto has opened
     * something here: other phones needn't download them.
     */
    static void prefetch(Context context, @Nullable JSONArray items) {
        if (items == null) return;
        Context app = context.getApplicationContext() != null ? context.getApplicationContext() : context;
        List<String[]> covers = new ArrayList<>();
        for (int i = 0; i < items.length() && covers.size() < PREFETCH; i++) {
            JSONObject item = items.optJSONObject(i);
            JSONArray art = item == null ? null : item.optJSONArray("art");
            if (art == null || iconRes(item.optString("icon")) != 0) continue;
            List<String> urls = new ArrayList<>();
            for (int j = 0; j < art.length(); j++) if (!art.optString(j).isEmpty()) urls.add(art.optString(j));
            if (!urls.isEmpty()) covers.add(urls.toArray(new String[0]));
        }
        if (covers.isEmpty()) return;
        prefetcher.execute(() -> {
            File dir = new File(app.getCacheDir(), DIR);
            if (!dir.isDirectory()) return;
            try {
                for (String[] urls : covers) {
                    String key = key(app, String.join("\n", urls));
                    if (new File(dir, key + ".jpg").exists()) continue;
                    Long failed = failedAt.get(key);
                    if (failed != null && SystemClock.elapsedRealtime() - failed < RETRY_MS) continue;
                    await(join(app, key, urls, true), null);
                }
            } catch (RuntimeException e) {
                Log.w(TAG, "could not draw covers ahead", e);
            }
        });
    }

    /** One of the built-in icons; null for a name it doesn't have. */
    @Nullable
    static Uri iconUri(Context context, String name) {
        if (iconRes(name) == 0) return null;
        return new Uri.Builder()
                .scheme("content")
                .authority(context.getPackageName() + ".artwork")
                .appendPath("icon-" + name + ".png")
                .build();
    }

    @DrawableRes
    private static int iconRes(String name) {
        switch (name) {
            case "home": return R.drawable.aa_home;
            case "explore": return R.drawable.aa_explore;
            case "library": return R.drawable.aa_library;
            case "recent": return R.drawable.aa_recent;
            case "playlists": return R.drawable.aa_playlists;
            case "albums": return R.drawable.aa_albums;
            case "songs": return R.drawable.aa_songs;
            case "artists": return R.drawable.aa_artists;
            case "downloads": return R.drawable.aa_downloads;
            case "liked": return R.drawable.aa_liked;
            case "mix": return R.drawable.aa_mix;
            case "search": return R.drawable.aa_search;
            default: return 0;
        }
    }

    @Override
    public boolean onCreate() {
        Context context = getContext();
        if (context != null) renders.execute(() -> deleteAll(new File(context.getCacheDir(), OLD_DIR)));
        return true;
    }

    @Nullable
    @Override
    public ParcelFileDescriptor openFile(@NonNull Uri uri, @NonNull String mode) throws FileNotFoundException {
        return openFile(uri, mode, null);
    }

    @Nullable
    @Override
    public ParcelFileDescriptor openFile(@NonNull Uri uri, @NonNull String mode, @Nullable CancellationSignal signal)
            throws FileNotFoundException {
        if (!"r".equals(mode)) throw new FileNotFoundException("read-only");
        String name = uri.getLastPathSegment();
        if (name == null) throw new FileNotFoundException(uri.toString());
        Matcher icon = ICON.matcher(name);
        if (icon.matches()) return openIcon(icon.group(1), uri);
        if (!NAME.matcher(name).matches()) throw new FileNotFoundException(uri.toString());
        File file = new File(dir(getContext()), name);
        // Opened before anything else: once open, pruning can't take it away.
        ParcelFileDescriptor fd = open(file);
        if (fd != null) {
            long now = System.currentTimeMillis();
            if (now - file.lastModified() > TOUCH_MS && !file.setLastModified(now)) Log.w(TAG, "could not date " + name);
            return fd;
        }
        String key = name.substring(0, 40);
        String[] urls = sources(getContext(), uri, key);
        if (urls == null) throw new FileNotFoundException(uri.toString());
        File out = fetch(getContext(), key, urls, signal);
        // The partial one may have just made way for the whole collage.
        fd = out != null ? open(out) : null;
        if (fd == null) fd = open(file);
        if (fd == null) throw new FileNotFoundException(uri.toString());
        return fd;
    }

    @Nullable
    private static ParcelFileDescriptor open(File file) {
        try {
            return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY);
        } catch (FileNotFoundException e) {
            return null;
        }
    }

    /** The cover, or what there is of it: a collage that came in part shows its first cover until the next try. */
    @Nullable
    private static File fetch(Context context, String key, String[] urls, @Nullable CancellationSignal signal) {
        File part = new File(dir(context), key + PART);
        Long failed = failedAt.get(key);
        if (failed != null && SystemClock.elapsedRealtime() - failed < RETRY_MS) return part.exists() ? part : null;
        if (!waiting.tryAcquire()) {
            // Too many waiting already: this request goes without, its render goes on for the next one.
            join(context, key, urls, false);
            return part.exists() ? part : null;
        }
        try {
            File out = await(join(context, key, urls, true), signal);
            return out != null ? out : part.exists() ? part : null;
        } finally {
            waiting.release();
        }
    }

    private static Job join(Context context, String key, String[] urls, boolean wait) {
        synchronized (jobs) {
            Job job = jobs.get(key);
            if (job == null) {
                job = new Job(context, key, urls);
                jobs.put(key, job);
                renders.execute(job);
            }
            if (wait) job.waiters++;
            return job;
        }
    }

    @Nullable
    private static File await(Job job, @Nullable CancellationSignal signal) {
        long until = SystemClock.elapsedRealtime() + WAIT_MS;
        boolean cancelled = false;
        try {
            for (long left = WAIT_MS; left > 0; left = until - SystemClock.elapsedRealtime()) {
                if (job.done.await(Math.min(left, 250), TimeUnit.MILLISECONDS)) return job.result;
                if (signal != null && signal.isCanceled()) {
                    cancelled = true;
                    break;
                }
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } finally {
            leave(job, cancelled);
        }
        if (cancelled) throw new OperationCanceledException();
        return null;
    }

    private static void leave(Job job, boolean cancelled) {
        synchronized (jobs) {
            if (--job.waiters > 0 || job.done.getCount() == 0) return;
            // Nobody waits for it now. Not started, it goes, or a fast scroll would leave a queue of covers already
            // off screen ahead of the ones on it; started, it finishes for the next request unless the car gave up.
            if (job.started && !cancelled) return;
            job.cancel();
            jobs.remove(job.key, job);
            renders.remove(job);
        }
    }

    private static final class Job implements Runnable {
        final Context context;
        final String key;
        final String[] urls;
        final CountDownLatch done = new CountDownLatch(1);
        final Set<HttpURLConnection> connections = ConcurrentHashMap.newKeySet();
        final List<Future<Bitmap>> loads = new ArrayList<>(4);
        int waiters; // guarded by jobs
        boolean started; // guarded by jobs
        volatile boolean cancelled;
        @Nullable
        volatile File result;

        Job(Context context, String key, String[] urls) {
            this.context = context;
            this.key = key;
            this.urls = urls;
        }

        @Override
        public void run() {
            try {
                synchronized (jobs) {
                    if (cancelled) return;
                    started = true;
                }
                result = render(this);
            } catch (RuntimeException e) {
                Log.w(TAG, "could not draw a cover", e);
            } finally {
                synchronized (jobs) {
                    jobs.remove(key, this);
                }
                done.countDown();
            }
        }

        void cancel() {
            cancelled = true;
            synchronized (loads) {
                for (Future<Bitmap> f : loads) f.cancel(true);
            }
            for (HttpURLConnection c : connections) c.disconnect();
        }
    }

    private ParcelFileDescriptor openIcon(String name, Uri uri) throws FileNotFoundException {
        int res = iconRes(name);
        if (res == 0) throw new FileNotFoundException(uri.toString());
        File file = new File(dir(getContext()), "icon-" + name + ".png");
        // Drawn again once per process, so an updated icon replaces the old file.
        if (iconsDrawn.add(name) || !file.exists()) {
            Drawable drawable = ContextCompat.getDrawable(getContext(), res);
            if (drawable == null) throw new FileNotFoundException(uri.toString());
            Bitmap out = Bitmap.createBitmap(ICON_SIZE, ICON_SIZE, Bitmap.Config.ARGB_8888);
            drawable.setBounds(0, 0, ICON_SIZE, ICON_SIZE);
            drawable.draw(new Canvas(out));
            if (!save(out, Bitmap.CompressFormat.PNG, file)) throw new FileNotFoundException(uri.toString());
        }
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY);
    }

    private static File dir(Context context) {
        File dir = new File(context.getCacheDir(), DIR);
        //noinspection ResultOfMethodCallIgnored
        dir.mkdirs();
        return dir;
    }

    /** One cover, or a 2×2 collage when there are four (the app's rule), downloaded side by side. */
    @Nullable
    private static File render(Job job) {
        long deadline = SystemClock.elapsedRealtime() + RENDER_MS;
        int count = job.urls.length >= 4 ? 4 : 1;
        int size = count == 4 ? SIZE / 2 : SIZE;
        synchronized (job.loads) {
            for (int i = 0; i < count; i++) {
                String url = job.urls[i];
                job.loads.add(downloads.submit(() -> load(job, url, size, deadline)));
            }
        }
        Bitmap[] covers = new Bitmap[count];
        int loaded = 0;
        for (int i = 0; i < count; i++) {
            try {
                long left = Math.max(0, deadline - SystemClock.elapsedRealtime());
                covers[i] = job.loads.get(i).get(left, TimeUnit.MILLISECONDS);
            } catch (ExecutionException | TimeoutException | CancellationException e) {
                // Left out.
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                break;
            }
            if (covers[i] != null) loaded++;
        }
        synchronized (job.loads) {
            for (Future<Bitmap> f : job.loads) f.cancel(true);
        }
        for (HttpURLConnection c : job.connections) c.disconnect();

        File dir = dir(job.context);
        File part = new File(dir, job.key + PART);
        if (loaded == count) {
            failedAt.remove(job.key);
            File file = new File(dir, job.key + ".jpg");
            if (!save(draw(covers), Bitmap.CompressFormat.JPEG, file)) return null;
            //noinspection ResultOfMethodCallIgnored
            part.delete();
            return file;
        }
        if (job.cancelled) return null;
        long now = SystemClock.elapsedRealtime();
        failedAt.put(job.key, now);
        if (failedAt.size() > 256) failedAt.values().removeIf(t -> now - t >= RETRY_MS);
        for (Bitmap cover : covers) {
            if (cover == null) continue;
            // Saved apart, so it isn't kept for good with holes in it.
            return save(draw(new Bitmap[] { cover }), Bitmap.CompressFormat.JPEG, part) ? part : null;
        }
        return null;
    }

    private static Bitmap draw(Bitmap[] covers) {
        Bitmap out = Bitmap.createBitmap(SIZE, SIZE, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(out);
        Paint paint = new Paint(Paint.FILTER_BITMAP_FLAG);
        if (covers.length < 4) {
            drawSquare(canvas, covers[0], new Rect(0, 0, SIZE, SIZE), paint);
            return out;
        }
        int half = SIZE / 2;
        for (int i = 0; i < 4; i++) {
            drawSquare(canvas, covers[i], new Rect((i % 2) * half, (i / 2) * half, (i % 2 + 1) * half, (i / 2 + 1) * half), paint);
        }
        return out;
    }

    private static boolean save(Bitmap bitmap, Bitmap.CompressFormat format, File target) {
        File tmp = new File(target.getPath() + "." + Thread.currentThread().getId() + ".tmp");
        try (OutputStream os = new FileOutputStream(tmp)) {
            bitmap.compress(format, 88, os);
        } catch (IOException e) {
            //noinspection ResultOfMethodCallIgnored
            tmp.delete();
            return false;
        }
        if (!tmp.renameTo(target)) return false;
        prune(target.getParentFile());
        return true;
    }

    private static void drawSquare(Canvas canvas, Bitmap src, Rect dst, Paint paint) {
        int side = squareSide(src.getWidth(), src.getHeight());
        int x = (src.getWidth() - side) / 2;
        int y = (src.getHeight() - side) / 2;
        canvas.drawBitmap(src, new Rect(x, y, x + side, y + side), dst, paint);
    }

    /**
     * The centred square to keep. A 4:3 frame (YouTube's hqdefault and
     * sddefault) is a 16:9 picture between black bars, so only its middle
     * band counts, as `.cover-zoom` does in the app.
     */
    private static int squareSide(int width, int height) {
        int side = Math.min(width, height);
        if (Math.abs(width * 3 - height * 4) <= width / 40) side = Math.min(side, width * 9 / 16);
        return side;
    }

    @Nullable
    private static Bitmap load(Job job, String url, int size, long deadline) {
        try {
            byte[] bytes;
            if (url.startsWith(LOCAL_PREFIX)) {
                bytes = readLocal(job.context, URLDecoder.decode(url.substring(LOCAL_PREFIX.length()), "UTF-8"));
            } else if (url.startsWith("https://") || url.startsWith("http://")) {
                bytes = readRemote(job, url, deadline);
            } else {
                return null;
            }
            if (bytes == null) return null;
            BitmapFactory.Options bounds = new BitmapFactory.Options();
            bounds.inJustDecodeBounds = true;
            BitmapFactory.decodeByteArray(bytes, 0, bytes.length, bounds);
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null;
            int side = squareSide(bounds.outWidth, bounds.outHeight);
            BitmapFactory.Options opts = new BitmapFactory.Options();
            opts.inSampleSize = 1;
            while (side / (opts.inSampleSize * 2) >= size) opts.inSampleSize *= 2;
            return BitmapFactory.decodeByteArray(bytes, 0, bytes.length, opts);
        } catch (IOException | RuntimeException e) {
            return null;
        }
    }

    /** A downloaded cover; only from this app's own storage. */
    @Nullable
    private static byte[] readLocal(Context context, String path) throws IOException {
        File file = new File(path).getCanonicalFile();
        String root = context.getFilesDir().getParentFile().getCanonicalPath() + File.separator;
        if (!file.getPath().startsWith(root) || !file.isFile() || file.length() > MAX_BYTES) return null;
        try (InputStream in = new FileInputStream(file)) {
            return readAll(in, Long.MAX_VALUE);
        }
    }

    /** Within the render's deadline: connect and read timeouts alone don't add up to one. */
    @Nullable
    private static byte[] readRemote(Job job, String url, long deadline) throws IOException {
        int left = (int) (deadline - SystemClock.elapsedRealtime());
        if (left <= 0 || job.cancelled) return null;
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setConnectTimeout(left);
        conn.setReadTimeout(left);
        job.connections.add(conn);
        try {
            // Cancelled before the connection was there to be closed.
            if (job.cancelled || conn.getResponseCode() != 200) return null;
            try (InputStream in = conn.getInputStream()) {
                return readAll(in, deadline);
            }
        } finally {
            job.connections.remove(conn);
            conn.disconnect();
        }
    }

    @Nullable
    private static byte[] readAll(InputStream in, long deadline) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[16384];
        int n;
        while ((n = in.read(buf)) != -1) {
            out.write(buf, 0, n);
            if (out.size() > MAX_BYTES || SystemClock.elapsedRealtime() > deadline) return null;
        }
        return out.toByteArray();
    }

    /** Least recently served first. Every few saves: listing the folder isn't free. */
    private static void prune(File dir) {
        if (saves.getAndIncrement() % 20 != 0 || !pruning.compareAndSet(false, true)) return;
        try {
            File[] files = dir.listFiles();
            if (files == null || files.length <= MAX_CACHED) return;
            long now = System.currentTimeMillis();
            List<Dated> covers = new ArrayList<>(files.length);
            for (File f : files) {
                String name = f.getName();
                long date = f.lastModified();
                // Another thread's, still being written, unless it's old.
                if (name.endsWith(".tmp")) {
                    //noinspection ResultOfMethodCallIgnored
                    if (now - date > 60_000) f.delete();
                    continue;
                }
                if (!name.startsWith("icon-")) covers.add(new Dated(f, date));
            }
            if (covers.size() <= MAX_CACHED) return;
            Collections.sort(covers, (a, b) -> Long.compare(a.date, b.date));
            for (int i = 0; i < covers.size() - MAX_CACHED * 3 / 4; i++) {
                //noinspection ResultOfMethodCallIgnored
                covers.get(i).file.delete();
            }
        } finally {
            pruning.set(false);
        }
    }

    private static final class Dated {
        final File file;
        final long date;

        Dated(File file, long date) {
            this.file = file;
            this.date = date;
        }
    }

    private static ThreadPoolExecutor pool(String name, int threads) {
        ThreadPoolExecutor pool = new ThreadPoolExecutor(threads, threads, 30, TimeUnit.SECONDS,
                new LinkedBlockingQueue<>(), r -> {
                    Thread t = new Thread(r, name);
                    t.setDaemon(true);
                    return t;
                });
        pool.allowCoreThreadTimeOut(true);
        return pool;
    }

    /** The URLs the URI carries, if this app signed them. */
    @Nullable
    private static String[] sources(Context context, Uri uri, String key) {
        String data = uri.getQueryParameter("u");
        if (data == null) return null;
        String joined;
        try {
            joined = new String(Base64.decode(data, B64), StandardCharsets.UTF_8);
        } catch (IllegalArgumentException e) {
            return null;
        }
        byte[] expected = key(context, joined).getBytes(StandardCharsets.UTF_8);
        if (joined.isEmpty() || !MessageDigest.isEqual(expected, key.getBytes(StandardCharsets.UTF_8))) return null;
        return joined.split("\n");
    }

    private static String key(Context context, String joined) {
        byte[] digest;
        synchronized (macLock) {
            if (mac == null) mac = newMac(context);
            digest = mac.doFinal(joined.getBytes(StandardCharsets.UTF_8));
        }
        StringBuilder hex = new StringBuilder(40);
        for (int i = 0; i < 20; i++) {
            hex.append(Character.forDigit((digest[i] >> 4) & 15, 16)).append(Character.forDigit(digest[i] & 15, 16));
        }
        return hex.toString();
    }

    private static Mac newMac(Context context) {
        try {
            Mac m = Mac.getInstance("HmacSHA256");
            m.init(new SecretKeySpec(secret(context), "HmacSHA256"));
            return m;
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException(e);
        }
    }

    /** Per install and out of backups; without it saved, URIs last as long as the process. */
    private static byte[] secret(Context context) {
        File file = new File(context.getNoBackupFilesDir(), "artwork.key");
        try (InputStream in = new FileInputStream(file)) {
            byte[] key = readAll(in, Long.MAX_VALUE);
            if (key != null && key.length == 32) return key;
        } catch (IOException e) {
            // First time: made below.
        }
        byte[] key = new byte[32];
        new SecureRandom().nextBytes(key);
        File tmp = new File(file.getPath() + ".tmp");
        try (OutputStream out = new FileOutputStream(tmp)) {
            out.write(key);
        } catch (IOException e) {
            Log.w(TAG, "could not save the artwork key", e);
            return key;
        }
        if (!tmp.renameTo(file)) Log.w(TAG, "could not save the artwork key");
        return key;
    }

    private static void deleteAll(File dir) {
        File[] files = dir.listFiles();
        if (files == null) return;
        //noinspection ResultOfMethodCallIgnored
        for (File f : files) f.delete();
        //noinspection ResultOfMethodCallIgnored
        dir.delete();
    }

    @Nullable
    @Override
    public String getType(@NonNull Uri uri) {
        String name = uri.getLastPathSegment();
        return name != null && name.endsWith(".png") ? "image/png" : "image/jpeg";
    }

    @Nullable
    @Override
    public Cursor query(@NonNull Uri uri, @Nullable String[] projection, @Nullable String selection,
                        @Nullable String[] selectionArgs, @Nullable String sortOrder) {
        return null;
    }

    @Nullable
    @Override
    public Uri insert(@NonNull Uri uri, @Nullable ContentValues values) {
        return null;
    }

    @Override
    public int delete(@NonNull Uri uri, @Nullable String selection, @Nullable String[] selectionArgs) {
        return 0;
    }

    @Override
    public int update(@NonNull Uri uri, @Nullable ContentValues values, @Nullable String selection,
                      @Nullable String[] selectionArgs) {
        return 0;
    }
}
