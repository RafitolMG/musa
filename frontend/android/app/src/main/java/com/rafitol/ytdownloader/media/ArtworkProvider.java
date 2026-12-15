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
import android.os.ParcelFileDescriptor;

import androidx.annotation.DrawableRes;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.core.content.ContextCompat;

import com.rafitol.ytdownloader.R;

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
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Cover art for Android Auto's lists. It only accepts content:// URIs, so each
 * cover (or 2×2 collage of four) gets one here; the image is fetched, cropped
 * square and cached the first time it is opened.
 *
 * Only covers this app registered are served, so other apps can't use it to
 * fetch arbitrary URLs.
 *
 * It also serves the built-in icons (tabs, library rows) as white PNGs drawn
 * from their vector drawables: a content:// image is what Android Auto is known
 * to load here, and it tints them by their alpha.
 */
public class ArtworkProvider extends ContentProvider {
    private static final int SIZE = 480;
    private static final int ICON_SIZE = 192;
    private static final int MAX_CACHED = 600;
    private static final int MAX_BYTES = 8 * 1024 * 1024;
    private static final String LOCAL_PREFIX = "https://localhost/_capacitor_file_";
    private static final Pattern NAME = Pattern.compile("[0-9a-f]{40}\\.jpg");
    private static final Pattern ICON = Pattern.compile("icon-([a-z]+)\\.png");

    private static final Map<String, String[]> sources = new ConcurrentHashMap<>();
    private static final Set<String> iconsDrawn = ConcurrentHashMap.newKeySet();

    static Uri uriFor(Context context, List<String> urls) {
        String key = sha1(String.join("\n", urls));
        sources.put(key, urls.toArray(new String[0]));
        return new Uri.Builder()
                .scheme("content")
                .authority(context.getPackageName() + ".artwork")
                .appendPath(key + ".jpg")
                .build();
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
        return true;
    }

    @Nullable
    @Override
    public ParcelFileDescriptor openFile(@NonNull Uri uri, @NonNull String mode) throws FileNotFoundException {
        if (!"r".equals(mode)) throw new FileNotFoundException("read-only");
        String name = uri.getLastPathSegment();
        if (name == null) throw new FileNotFoundException(uri.toString());
        Matcher icon = ICON.matcher(name);
        if (icon.matches()) return openIcon(icon.group(1), uri);
        if (!NAME.matcher(name).matches()) throw new FileNotFoundException(uri.toString());
        File file = new File(dir(), name);
        if (!file.exists()) {
            String[] urls = sources.get(name.substring(0, 40));
            if (urls == null) throw new FileNotFoundException(uri.toString());
            render(urls, file);
        }
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY);
    }

    private ParcelFileDescriptor openIcon(String name, Uri uri) throws FileNotFoundException {
        int res = iconRes(name);
        if (res == 0) throw new FileNotFoundException(uri.toString());
        File file = new File(dir(), "icon-" + name + ".png");
        // Drawn again once per process, so an updated icon replaces the old file.
        if (iconsDrawn.add(name) || !file.exists()) {
            Drawable drawable = ContextCompat.getDrawable(getContext(), res);
            if (drawable == null) throw new FileNotFoundException(uri.toString());
            Bitmap out = Bitmap.createBitmap(ICON_SIZE, ICON_SIZE, Bitmap.Config.ARGB_8888);
            drawable.setBounds(0, 0, ICON_SIZE, ICON_SIZE);
            drawable.draw(new Canvas(out));
            save(out, Bitmap.CompressFormat.PNG, file);
        }
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY);
    }

    private File dir() {
        File dir = new File(getContext().getCacheDir(), "android-auto-art");
        //noinspection ResultOfMethodCallIgnored
        dir.mkdirs();
        return dir;
    }

    /** One cover, or a 2×2 collage when there are four (the app's rule). */
    private void render(String[] urls, File target) throws FileNotFoundException {
        Bitmap out = Bitmap.createBitmap(SIZE, SIZE, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(out);
        Paint paint = new Paint(Paint.FILTER_BITMAP_FLAG);
        boolean any = false;
        if (urls.length >= 4) {
            int half = SIZE / 2;
            for (int i = 0; i < 4; i++) {
                Bitmap tile = load(urls[i], half);
                if (tile == null) continue;
                drawSquare(canvas, tile, new Rect((i % 2) * half, (i / 2) * half, (i % 2 + 1) * half, (i / 2 + 1) * half), paint);
                any = true;
            }
        } else {
            Bitmap cover = load(urls[0], SIZE);
            if (cover != null) {
                drawSquare(canvas, cover, new Rect(0, 0, SIZE, SIZE), paint);
                any = true;
            }
        }
        if (!any) throw new FileNotFoundException("no cover could be loaded");
        save(out, Bitmap.CompressFormat.JPEG, target);
    }

    private void save(Bitmap bitmap, Bitmap.CompressFormat format, File target) throws FileNotFoundException {
        File tmp = new File(target.getPath() + "." + Thread.currentThread().getId() + ".tmp");
        try (OutputStream os = new FileOutputStream(tmp)) {
            bitmap.compress(format, 88, os);
        } catch (IOException e) {
            //noinspection ResultOfMethodCallIgnored
            tmp.delete();
            throw new FileNotFoundException(e.getMessage());
        }
        if (!tmp.renameTo(target)) throw new FileNotFoundException("could not cache " + target.getName());
        prune();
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
    private Bitmap load(String url, int size) {
        try {
            byte[] bytes;
            if (url.startsWith(LOCAL_PREFIX)) {
                bytes = readLocal(URLDecoder.decode(url.substring(LOCAL_PREFIX.length()), "UTF-8"));
            } else if (url.startsWith("https://") || url.startsWith("http://")) {
                bytes = readRemote(url);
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
    private byte[] readLocal(String path) throws IOException {
        File file = new File(path).getCanonicalFile();
        String root = getContext().getFilesDir().getParentFile().getCanonicalPath() + File.separator;
        if (!file.getPath().startsWith(root) || !file.isFile() || file.length() > MAX_BYTES) return null;
        try (InputStream in = new FileInputStream(file)) {
            return readAll(in);
        }
    }

    @Nullable
    private static byte[] readRemote(String url) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setConnectTimeout(8000);
        conn.setReadTimeout(10000);
        try {
            if (conn.getResponseCode() != 200) return null;
            try (InputStream in = conn.getInputStream()) {
                return readAll(in);
            }
        } finally {
            conn.disconnect();
        }
    }

    @Nullable
    private static byte[] readAll(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[16384];
        int n;
        while ((n = in.read(buf)) != -1) {
            out.write(buf, 0, n);
            if (out.size() > MAX_BYTES) return null;
        }
        return out.toByteArray();
    }

    private void prune() {
        File[] files = dir().listFiles();
        if (files == null || files.length <= MAX_CACHED) return;
        Arrays.sort(files, (a, b) -> Long.compare(a.lastModified(), b.lastModified()));
        for (int i = 0; i < files.length - MAX_CACHED * 3 / 4; i++) {
            //noinspection ResultOfMethodCallIgnored
            files[i].delete();
        }
    }

    private static String sha1(String s) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-1").digest(s.getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder();
            for (byte b : digest) hex.append(String.format("%02x", b));
            return hex.toString();
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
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
