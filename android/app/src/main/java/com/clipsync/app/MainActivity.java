package com.clipsync.app;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.pm.ApplicationInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.WebSettings;
import android.webkit.WebView;
import com.getcapacitor.BridgeActivity;
import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

public class MainActivity extends BridgeActivity {

    private static final int MAX_ACTIVE_SAVES = 4;
    private static final int MAX_CHUNK_BASE64_LEN = 1024 * 1024; // ~768 KB decoded cap per call

    private final Map<String, PendingSave> pendingSaves = new ConcurrentHashMap<>();

    private static final class PendingSave {
        final OutputStream stream;
        final Uri mediaUri;
        final File legacyFile;

        PendingSave(OutputStream stream, Uri mediaUri, File legacyFile) {
            this.stream = stream;
            this.mediaUri = mediaUri;
            this.legacyFile = legacyFile;
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView != null) {
            // Allow plain local Wi-Fi (ws://192.168.x.x) in DEBUG builds only so
            // developers/GitHub APK users can test offline LAN alongside https:// rooms.
            // Play Store RELEASE builds keep strict HTTPS/WSS-only mixed-content blocking.
            boolean isDebuggable = (getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
            if (isDebuggable) {
                webView.getSettings().setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
            }

            // Native chunked file saver for direct P2P WebRTC downloads (no storage permission needed)
            webView.addJavascriptInterface(new NoteJotterFileBridge(), "NoteJotterFiles");
        }
    }

    @Override
    public void onDestroy() {
        for (String token : pendingSaves.keySet()) {
            abortInternal(token);
        }
        super.onDestroy();
    }

    private static String sanitizeFileName(String raw) {
        if (raw == null) return "shared-file.bin";
        String cleaned = raw
            .replaceAll("[\\u0000-\\u001f\\u007f]", "")
            .replaceAll("[\\\\/]+", "_")
            .replaceAll("\\.\\.+", ".")
            .replaceAll("^\\.+", "")
            .trim();
        if (cleaned.length() > 140) {
            cleaned = cleaned.substring(0, 140);
        }
        return cleaned.isEmpty() ? "shared-file.bin" : cleaned;
    }

    private void abortInternal(String token) {
        if (token == null) return;
        PendingSave save = pendingSaves.remove(token);
        if (save == null) return;
        try {
            save.stream.close();
        } catch (Exception ignored) {}
        if (save.mediaUri != null) {
            try {
                getContentResolver().delete(save.mediaUri, null, null);
            } catch (Exception ignored) {}
        }
        if (save.legacyFile != null && save.legacyFile.exists()) {
            try {
                //noinspection ResultOfMethodCallIgnored
                save.legacyFile.delete();
            } catch (Exception ignored) {}
        }
    }

    private final class NoteJotterFileBridge {

        @JavascriptInterface
        public String beginSave(String rawFileName) {
            if (pendingSaves.size() >= MAX_ACTIVE_SAVES) {
                return "";
            }
            String safeName = sanitizeFileName(rawFileName);
            String token = UUID.randomUUID().toString();

            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ContentResolver resolver = getContentResolver();
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                    values.put(MediaStore.Downloads.MIME_TYPE, "application/octet-stream");
                    values.put(
                        MediaStore.Downloads.RELATIVE_PATH,
                        Environment.DIRECTORY_DOWNLOADS + "/NoteJotter"
                    );
                    values.put(MediaStore.Downloads.IS_PENDING, 1);

                    Uri uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                    if (uri == null) return "";
                    OutputStream rawOut = resolver.openOutputStream(uri, "w");
                    if (rawOut == null) {
                        resolver.delete(uri, null, null);
                        return "";
                    }
                    pendingSaves.put(token, new PendingSave(new BufferedOutputStream(rawOut, 65536), uri, null));
                    return token;
                } else {
                    File dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                    if (dir == null) {
                        dir = getFilesDir();
                    }
                    if (!dir.exists()) {
                        //noinspection ResultOfMethodCallIgnored
                        dir.mkdirs();
                    }
                    File target = new File(dir, safeName);
                    if (target.exists()) {
                        target = new File(dir, System.currentTimeMillis() + "_" + safeName);
                    }
                    OutputStream out = new BufferedOutputStream(new FileOutputStream(target), 65536);
                    pendingSaves.put(token, new PendingSave(out, null, target));
                    return token;
                }
            } catch (Exception e) {
                return "";
            }
        }

        @JavascriptInterface
        public boolean writeChunk(String token, String base64Chunk) {
            if (token == null || base64Chunk == null || base64Chunk.length() > MAX_CHUNK_BASE64_LEN) {
                return false;
            }
            PendingSave save = pendingSaves.get(token);
            if (save == null) return false;
            try {
                byte[] bytes = Base64.decode(base64Chunk, Base64.DEFAULT);
                save.stream.write(bytes);
                return true;
            } catch (Exception e) {
                abortInternal(token);
                return false;
            }
        }

        @JavascriptInterface
        public boolean finishSave(String token) {
            if (token == null) return false;
            PendingSave save = pendingSaves.remove(token);
            if (save == null) return false;
            try {
                save.stream.flush();
                save.stream.close();
                if (save.mediaUri != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ContentValues done = new ContentValues();
                    done.put(MediaStore.Downloads.IS_PENDING, 0);
                    getContentResolver().update(save.mediaUri, done, null, null);
                }
                return true;
            } catch (Exception e) {
                if (save.mediaUri != null) {
                    try {
                        getContentResolver().delete(save.mediaUri, null, null);
                    } catch (Exception ignored) {}
                }
                return false;
            }
        }

        @JavascriptInterface
        public void abortSave(String token) {
            abortInternal(token);
        }
    }
}
