package com.clipsync.app;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.res.AssetFileDescriptor;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.provider.Settings;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.MimeTypeMap;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.content.FileProvider;
import com.getcapacitor.BridgeActivity;
import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.text.TextRecognition;
import com.google.mlkit.vision.text.TextRecognizer;
import com.google.mlkit.vision.text.latin.TextRecognizerOptions;
import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.net.URLDecoder;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.util.Enumeration;
import java.util.HashSet;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import org.json.JSONArray;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {

    private static final int MAX_ACTIVE_SAVES = 4;
    private static final int MAX_CHUNK_BASE64_LEN = 1024 * 1024; // ~768 KB decoded cap per call
    private static final int MAX_TRACKED_SAVED_URIS = 150;

    private static final String PREFS_NAME = "notejotter_file_prefs";
    private static final String KEY_SAVE_MODE = "save_mode"; // "default" | "subfolder" | "custom"
    private static final String KEY_SAVE_TREE_URI = "save_tree_uri";
    private static final String KEY_SAVE_LABEL = "save_folder_label";
    private static final String KEY_SAVED_URIS = "saved_file_uris_json";
    private static final String KEY_SHARED_FILES = "shared_file_records_json";

    private static final Set<String> DANGEROUS_EXTENSIONS = new HashSet<>();
    static {
        DANGEROUS_EXTENSIONS.add("html");
        DANGEROUS_EXTENSIONS.add("htm");
        DANGEROUS_EXTENSIONS.add("xhtml");
        DANGEROUS_EXTENSIONS.add("svg");
        DANGEROUS_EXTENSIONS.add("js");
        DANGEROUS_EXTENSIONS.add("mjs");
        DANGEROUS_EXTENSIONS.add("dex");
        DANGEROUS_EXTENSIONS.add("jar");
        DANGEROUS_EXTENSIONS.add("sh");
        DANGEROUS_EXTENSIONS.add("bat");
        DANGEROUS_EXTENSIONS.add("exe");
    }

    private final Map<String, PendingSave> pendingSaves = new ConcurrentHashMap<>();
    private final Set<String> allowedSavedUris = ConcurrentHashMap.newKeySet();
    private final Map<String, JSONObject> sharedFileMap = new ConcurrentHashMap<>();
    private final AndroidLanHostServer lanHostServer = new AndroidLanHostServer();
    private ActivityResultLauncher<Intent> folderPickerLauncher;
    private ActivityResultLauncher<Intent> shareFilesPickerLauncher;

    private volatile boolean isApkDownloadRunning = false;
    private volatile boolean cancelApkDownloadRequested = false;
    private volatile String downloadedApkPath = "";
    private volatile String pendingInstallApkPath = "";
    private volatile String lastApkUpdateJson = "";

    private static final class PendingSave {
        final OutputStream stream;
        final Uri mediaUri;
        final File legacyFile;
        final boolean isMediaStore;
        final String fileName;
        final String locationLabel;

        PendingSave(
            OutputStream stream,
            Uri mediaUri,
            File legacyFile,
            boolean isMediaStore,
            String fileName,
            String locationLabel
        ) {
            this.stream = stream;
            this.mediaUri = mediaUri;
            this.legacyFile = legacyFile;
            this.isMediaStore = isMediaStore;
            this.fileName = fileName;
            this.locationLabel = locationLabel;
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        folderPickerLauncher = registerForActivityResult(
            new ActivityResultContracts.StartActivityForResult(),
            result -> {
                if (result.getResultCode() == Activity.RESULT_OK && result.getData() != null) {
                    Uri treeUri = result.getData().getData();
                    if (treeUri != null) {
                        int flags = result.getData().getFlags()
                            & (Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
                        if (flags == 0) {
                            flags = Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION;
                        }
                        try {
                            getContentResolver().takePersistableUriPermission(treeUri, flags);
                        } catch (Exception ignored) {}
                        String label = buildFriendlyTreeLabel(treeUri);
                        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
                        prefs.edit()
                            .putString(KEY_SAVE_MODE, "custom")
                            .putString(KEY_SAVE_TREE_URI, treeUri.toString())
                            .putString(KEY_SAVE_LABEL, label)
                            .apply();
                        notifySaveLocationChanged();
                        return;
                    }
                }
                notifySaveLocationChanged();
            }
        );

        shareFilesPickerLauncher = registerForActivityResult(
            new ActivityResultContracts.StartActivityForResult(),
            result -> {
                JSONArray picked = new JSONArray();
                if (result.getResultCode() == Activity.RESULT_OK && result.getData() != null) {
                    Intent data = result.getData();
                    ClipData clip = data.getClipData();
                    if (clip != null && clip.getItemCount() > 0) {
                        int count = Math.min(clip.getItemCount(), 12);
                        for (int i = 0; i < count; i++) {
                            Uri u = clip.getItemAt(i).getUri();
                            JSONObject rec = registerPersistentShareUri(u);
                            if (rec != null) picked.put(rec);
                        }
                    } else if (data.getData() != null) {
                        JSONObject rec = registerPersistentShareUri(data.getData());
                        if (rec != null) picked.put(rec);
                    }
                }
                notifyShareFilesPicked(picked);
            }
        );

        super.onCreate(savedInstanceState);
        loadAllowedSavedUris();
        loadSharedFilesRegistry();

        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView != null) {
            // Allow local Wi-Fi / hotspot WebSocket sync (ws://192.168.x.x) from https://localhost
            // so zero-server LAN mode works in release builds while keeping WebCrypto AES-256-GCM E2EE.
            // The JS layer blocks ws:// for any non-private public host.
            webView.getSettings().setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);

            // Native chunked file saver, folder picker & viewer bridge (zero storage permissions needed)
            webView.addJavascriptInterface(new NoteJotterFileBridge(), "NoteJotterFiles");
            // Native local Wi-Fi UDP discovery bridge (finds nearby NoteJotter PCs with zero server)
            webView.addJavascriptInterface(new NoteJotterLanBridge(), "NoteJotterLan");
            // Native in-app APK downloader & PackageInstaller bridge (eliminates stuck mobile browser downloads)
            webView.addJavascriptInterface(new AndroidUpdaterBridge(), "AndroidUpdater");
        }
    }

    @Override
    public void onResume() {
        super.onResume();
        resumePendingApkInstallIfAllowed();
    }

    @Override
    public void onDestroy() {
        lanHostServer.stop();
        for (String token : pendingSaves.keySet()) {
            abortInternal(token);
        }
        super.onDestroy();
    }

    private void loadAllowedSavedUris() {
        try {
            SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
            String raw = prefs.getString(KEY_SAVED_URIS, "[]");
            JSONArray arr = new JSONArray(raw);
            for (int i = 0; i < arr.length(); i++) {
                String u = arr.optString(i, "");
                if (!u.isEmpty()) {
                    allowedSavedUris.add(u);
                }
            }
        } catch (Exception ignored) {}
    }

    private void rememberSavedUri(String uriString) {
        if (uriString == null || uriString.isEmpty()) return;
        allowedSavedUris.add(uriString);
        try {
            SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
            String raw = prefs.getString(KEY_SAVED_URIS, "[]");
            JSONArray prev = new JSONArray(raw);
            JSONArray next = new JSONArray();
            next.put(uriString);
            for (int i = 0; i < prev.length() && next.length() < MAX_TRACKED_SAVED_URIS; i++) {
                String existing = prev.optString(i, "");
                if (!existing.isEmpty() && !existing.equals(uriString)) {
                    next.put(existing);
                }
            }
            prefs.edit().putString(KEY_SAVED_URIS, next.toString()).apply();
        } catch (Exception ignored) {}
    }

    private void notifySaveLocationChanged() {
        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView == null) return;
        final String json = buildSaveLocationJson();
        final String quoted = JSONObject.quote(json);
        runOnUiThread(() -> {
            try {
                webView.evaluateJavascript(
                    "window.dispatchEvent(new CustomEvent('notejotter:save-location-changed', { detail: JSON.parse(" + quoted + ") }));",
                    null
                );
            } catch (Exception ignored) {}
        });
    }

    private String buildSaveLocationJson() {
        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        String mode = prefs.getString(KEY_SAVE_MODE, "default");
        String treeUriStr = prefs.getString(KEY_SAVE_TREE_URI, "");
        String label = prefs.getString(KEY_SAVE_LABEL, "Downloads");

        if ("custom".equals(mode) && (treeUriStr == null || treeUriStr.isEmpty())) {
            mode = "default";
            label = "Downloads";
        } else if ("subfolder".equals(mode)) {
            label = "Downloads/NoteJotter";
        } else if (!"custom".equals(mode)) {
            mode = "default";
            label = "Downloads";
        }

        try {
            JSONObject obj = new JSONObject();
            obj.put("mode", mode);
            obj.put("label", label);
            obj.put("isCustom", "custom".equals(mode));
            return obj.toString();
        } catch (Exception e) {
            return "{\"mode\":\"default\",\"label\":\"Downloads\",\"isCustom\":false}";
        }
    }

    private static String buildFriendlyTreeLabel(Uri treeUri) {
        try {
            String docId = DocumentsContract.getTreeDocumentId(treeUri);
            if (docId != null && !docId.isEmpty()) {
                String decoded = URLDecoder.decode(docId, "UTF-8");
                if (decoded.startsWith("primary:")) {
                    String rel = decoded.substring("primary:".length());
                    if (rel.isEmpty()) return "Internal Storage";
                    if (rel.equalsIgnoreCase("Download")) return "Downloads";
                    if (rel.toLowerCase(Locale.US).startsWith("download/")) {
                        return "Downloads/" + rel.substring("download/".length());
                    }
                    return rel;
                }
                int colonIdx = decoded.indexOf(':');
                if (colonIdx > 0 && colonIdx < decoded.length() - 1) {
                    return "Storage/" + decoded.substring(colonIdx + 1);
                }
                return decoded;
            }
        } catch (Exception ignored) {}
        String last = treeUri.getLastPathSegment();
        return (last != null && !last.isEmpty()) ? last : "Custom Folder";
    }

    private static String extractExtension(String fileName) {
        if (fileName == null) return "";
        int dot = fileName.lastIndexOf('.');
        if (dot <= 0 || dot >= fileName.length() - 1) return "";
        return fileName.substring(dot + 1).toLowerCase(Locale.US);
    }

    private static String resolveSafeMimeType(String fileName, String hintedMime) {
        String ext = extractExtension(fileName);
        if (DANGEROUS_EXTENSIONS.contains(ext)) {
            return "application/octet-stream";
        }
        if (hintedMime != null) {
            String clean = hintedMime.trim().toLowerCase(Locale.US);
            int semi = clean.indexOf(';');
            if (semi > 0) clean = clean.substring(0, semi).trim();
            if (
                !clean.isEmpty()
                && !clean.equals("application/octet-stream")
                && !clean.equals("text/html")
                && !clean.equals("image/svg+xml")
                && !clean.equals("application/javascript")
                && !clean.equals("text/javascript")
                && !clean.equals("application/vnd.android.package-archive")
            ) {
                return clean;
            }
        }
        if (!ext.isEmpty()) {
            String fromMap = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
            if (
                fromMap != null
                && !fromMap.isEmpty()
                && !fromMap.equalsIgnoreCase("text/html")
                && !fromMap.equalsIgnoreCase("image/svg+xml")
                && !fromMap.equalsIgnoreCase("application/vnd.android.package-archive")
            ) {
                return fromMap;
            }
            if (ext.equals("webp")) return "image/webp";
            if (ext.equals("heic") || ext.equals("heif")) return "image/heic";
            if (ext.equals("mkv")) return "video/x-matroska";
            if (ext.equals("mov")) return "video/quicktime";
            if (ext.equals("webm")) return "video/webm";
            if (ext.equals("m4a")) return "audio/mp4";
            if (ext.equals("flac")) return "audio/flac";
            if (ext.equals("md") || ext.equals("log") || ext.equals("csv")) return "text/plain";
            if (ext.equals("json")) return "application/json";
            if (ext.equals("pdf")) return "application/pdf";
        }
        return "application/octet-stream";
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

    private boolean checkUriExists(Uri uri) {
        if (uri == null) return false;
        AssetFileDescriptor afd = null;
        try {
            afd = getContentResolver().openAssetFileDescriptor(uri, "r");
            return afd != null;
        } catch (Exception e) {
            return false;
        } finally {
            if (afd != null) {
                try {
                    afd.close();
                } catch (Exception ignored) {}
            }
        }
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
                if (save.isMediaStore) {
                    getContentResolver().delete(save.mediaUri, null, null);
                } else {
                    DocumentsContract.deleteDocument(getContentResolver(), save.mediaUri);
                }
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
        public String getSaveLocation() {
            return buildSaveLocationJson();
        }

        @JavascriptInterface
        public String setSavePreset(String preset) {
            SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
            if ("downloads_notejotter".equals(preset)) {
                prefs.edit()
                    .putString(KEY_SAVE_MODE, "subfolder")
                    .remove(KEY_SAVE_TREE_URI)
                    .putString(KEY_SAVE_LABEL, "Downloads/NoteJotter")
                    .apply();
            } else {
                prefs.edit()
                    .putString(KEY_SAVE_MODE, "default")
                    .remove(KEY_SAVE_TREE_URI)
                    .putString(KEY_SAVE_LABEL, "Downloads")
                    .apply();
            }
            return buildSaveLocationJson();
        }

        @JavascriptInterface
        public String resetSaveLocation() {
            return setSavePreset("downloads");
        }

        @JavascriptInterface
        public boolean pickSaveFolder() {
            if (folderPickerLauncher == null) return false;
            runOnUiThread(() -> {
                try {
                    Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
                    intent.addFlags(
                        Intent.FLAG_GRANT_READ_URI_PERMISSION
                            | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                            | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION
                            | Intent.FLAG_GRANT_PREFIX_URI_PERMISSION
                    );
                    folderPickerLauncher.launch(intent);
                } catch (Exception ignored) {
                    notifySaveLocationChanged();
                }
            });
            return true;
        }

        @JavascriptInterface
        public String beginSave(String rawFileName) {
            return beginSaveWithMime(rawFileName, "");
        }

        @JavascriptInterface
        public String beginSaveWithMime(String rawFileName, String rawMime) {
            if (pendingSaves.size() >= MAX_ACTIVE_SAVES) {
                return "";
            }
            String safeName = sanitizeFileName(rawFileName);
            String safeMime = resolveSafeMimeType(safeName, rawMime);
            String token = UUID.randomUUID().toString();

            SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
            String mode = prefs.getString(KEY_SAVE_MODE, "default");
            String treeUriStr = prefs.getString(KEY_SAVE_TREE_URI, "");
            String savedLabel = prefs.getString(KEY_SAVE_LABEL, "Downloads");

            // 1. Try user-selected custom SAF folder first if configured
            if ("custom".equals(mode) && treeUriStr != null && !treeUriStr.isEmpty()) {
                try {
                    Uri treeUri = Uri.parse(treeUriStr);
                    String treeDocId = DocumentsContract.getTreeDocumentId(treeUri);
                    Uri parentDocUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, treeDocId);
                    Uri docUri = DocumentsContract.createDocument(
                        getContentResolver(),
                        parentDocUri,
                        safeMime,
                        safeName
                    );
                    if (docUri != null) {
                        OutputStream rawOut = getContentResolver().openOutputStream(docUri, "w");
                        if (rawOut != null) {
                            pendingSaves.put(
                                token,
                                new PendingSave(
                                    new BufferedOutputStream(rawOut, 65536),
                                    docUri,
                                    null,
                                    false,
                                    safeName,
                                    savedLabel
                                )
                            );
                            return token;
                        }
                        try {
                            DocumentsContract.deleteDocument(getContentResolver(), docUri);
                        } catch (Exception ignored) {}
                    }
                } catch (Exception ignored) {
                    // Fall through cleanly to default Downloads folder if user deleted/revoked folder
                }
            }

            // 2. Default: public Downloads folder (or Downloads/NoteJotter preset) via MediaStore
            boolean useSubfolder = "subfolder".equals(mode);
            String relativePath = useSubfolder
                ? Environment.DIRECTORY_DOWNLOADS + "/NoteJotter"
                : Environment.DIRECTORY_DOWNLOADS;
            String locationLabel = useSubfolder ? "Downloads/NoteJotter" : "Downloads";

            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ContentResolver resolver = getContentResolver();
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                    values.put(MediaStore.Downloads.MIME_TYPE, safeMime);
                    values.put(MediaStore.Downloads.RELATIVE_PATH, relativePath);
                    values.put(MediaStore.Downloads.IS_PENDING, 1);

                    Uri uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                    if (uri == null) return "";
                    OutputStream rawOut = resolver.openOutputStream(uri, "w");
                    if (rawOut == null) {
                        resolver.delete(uri, null, null);
                        return "";
                    }
                    pendingSaves.put(
                        token,
                        new PendingSave(
                            new BufferedOutputStream(rawOut, 65536),
                            uri,
                            null,
                            true,
                            safeName,
                            locationLabel
                        )
                    );
                    return token;
                } else {
                    File baseDir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                    if (baseDir == null) {
                        baseDir = getFilesDir();
                    }
                    File dir = useSubfolder ? new File(baseDir, "NoteJotter") : baseDir;
                    if (!dir.exists()) {
                        //noinspection ResultOfMethodCallIgnored
                        dir.mkdirs();
                    }
                    File target = new File(dir, safeName);
                    if (target.exists()) {
                        target = new File(dir, System.currentTimeMillis() + "_" + safeName);
                    }
                    OutputStream out = new BufferedOutputStream(new FileOutputStream(target), 65536);
                    pendingSaves.put(
                        token,
                        new PendingSave(out, null, target, false, target.getName(), locationLabel)
                    );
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
            try {
                JSONObject res = new JSONObject(finishSaveDetailed(token));
                return res.optBoolean("ok", false);
            } catch (Exception e) {
                return false;
            }
        }

        @JavascriptInterface
        public String finishSaveDetailed(String token) {
            JSONObject fail = new JSONObject();
            try { fail.put("ok", false); } catch (Exception ignored) {}
            if (token == null) return fail.toString();
            PendingSave save = pendingSaves.remove(token);
            if (save == null) return fail.toString();
            try {
                save.stream.flush();
                save.stream.close();
                String finalUriStr = "";
                if (save.mediaUri != null) {
                    if (save.isMediaStore && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        ContentValues done = new ContentValues();
                        done.put(MediaStore.Downloads.IS_PENDING, 0);
                        getContentResolver().update(save.mediaUri, done, null, null);
                    }
                    finalUriStr = save.mediaUri.toString();
                } else if (save.legacyFile != null) {
                    Uri providerUri = FileProvider.getUriForFile(
                        MainActivity.this,
                        getPackageName() + ".fileprovider",
                        save.legacyFile
                    );
                    finalUriStr = providerUri.toString();
                }
                if (!finalUriStr.isEmpty()) {
                    rememberSavedUri(finalUriStr);
                }
                JSONObject out = new JSONObject();
                out.put("ok", true);
                out.put("uri", finalUriStr);
                out.put("label", save.locationLabel);
                out.put("fileName", save.fileName);
                return out.toString();
            } catch (Exception e) {
                if (save.mediaUri != null) {
                    try {
                        if (save.isMediaStore) {
                            getContentResolver().delete(save.mediaUri, null, null);
                        } else {
                            DocumentsContract.deleteDocument(getContentResolver(), save.mediaUri);
                        }
                    } catch (Exception ignored) {}
                }
                return fail.toString();
            }
        }

        @JavascriptInterface
        public boolean savedFileExists(String uriString) {
            if (uriString == null || !allowedSavedUris.contains(uriString)) return false;
            try {
                return checkUriExists(Uri.parse(uriString));
            } catch (Exception e) {
                return false;
            }
        }

        @JavascriptInterface
        public String openSavedFile(String uriString, String fileName, String hintedMime) {
            JSONObject out = new JSONObject();
            try {
                if (uriString == null || !allowedSavedUris.contains(uriString)) {
                    out.put("ok", false);
                    out.put("reason", "File reference unavailable");
                    return out.toString();
                }
                Uri uri = Uri.parse(uriString);
                if (!checkUriExists(uri)) {
                    out.put("ok", false);
                    out.put("missing", true);
                    out.put("reason", "File was moved or deleted");
                    return out.toString();
                }
                boolean isApk = fileName != null && fileName.toLowerCase(Locale.ROOT).endsWith(".apk");
                String safeMime = isApk
                    ? "application/vnd.android.package-archive"
                    : resolveSafeMimeType(fileName, hintedMime);
                runOnUiThread(() -> {
                    try {
                        if (isApk && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !getPackageManager().canRequestPackageInstalls()) {
                            Intent permIntent = new Intent(
                                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                Uri.parse("package:" + getPackageName())
                            );
                            permIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                            startActivity(permIntent);
                            return;
                        }
                        Intent viewIntent = new Intent(Intent.ACTION_VIEW);
                        viewIntent.setDataAndType(uri, safeMime);
                        viewIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                        if (isApk) {
                            startActivity(viewIntent);
                        } else {
                            Intent chooser = Intent.createChooser(viewIntent, "Open with");
                            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                            startActivity(chooser);
                        }
                    } catch (ActivityNotFoundException e) {
                        try {
                            Intent fallback = new Intent(Intent.ACTION_VIEW);
                            fallback.setDataAndType(uri, "*/*");
                            fallback.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                            Intent chooser = Intent.createChooser(fallback, "Open with");
                            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                            startActivity(chooser);
                        } catch (Exception ignored) {}
                    } catch (Exception ignored) {}
                });
                out.put("ok", true);
                return out.toString();
            } catch (Exception e) {
                try {
                    out.put("ok", false);
                    out.put("reason", "No app found to open this file");
                } catch (Exception ignored) {}
                return out.toString();
            }
        }

        @JavascriptInterface
        public void abortSave(String token) {
            abortInternal(token);
        }

        @JavascriptInterface
        public boolean pickShareFiles() {
            try {
                runOnUiThread(() -> {
                    try {
                        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                        intent.addCategory(Intent.CATEGORY_OPENABLE);
                        intent.setType("*/*");
                        intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                        intent.addFlags(
                            Intent.FLAG_GRANT_READ_URI_PERMISSION |
                            Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION
                        );
                        shareFilesPickerLauncher.launch(intent);
                    } catch (Exception ignored) {
                        notifyShareFilesPicked(new JSONArray());
                    }
                });
                return true;
            } catch (Exception e) {
                return false;
            }
        }

        @JavascriptInterface
        public String listSharedFiles() {
            JSONArray out = new JSONArray();
            for (JSONObject rec : sharedFileMap.values()) {
                try {
                    String uriStr = rec.optString("uri", "");
                    boolean exists = !uriStr.isEmpty() && checkUriExists(Uri.parse(uriStr));
                    JSONObject item = new JSONObject();
                    item.put("sharedId", rec.optString("sharedId"));
                    item.put("name", rec.optString("name"));
                    item.put("size", rec.optLong("size", 0));
                    item.put("mime", rec.optString("mime", "application/octet-stream"));
                    item.put("createdAt", rec.optLong("createdAt", 0));
                    item.put("exists", exists);
                    out.put(item);
                } catch (Exception ignored) {}
            }
            return out.toString();
        }

        @JavascriptInterface
        public String readSharedChunk(String sharedId, long offset, int length) {
            JSONObject out = new JSONObject();
            try {
                if (sharedId == null || !sharedFileMap.containsKey(sharedId)) {
                    out.put("ok", false);
                    out.put("missing", true);
                    out.put("reason", "File reference unavailable");
                    return out.toString();
                }
                JSONObject rec = sharedFileMap.get(sharedId);
                Uri uri = Uri.parse(rec.optString("uri", ""));
                int safeLen = Math.max(1, Math.min(256 * 1024, length > 0 ? length : 65536));
                long safeOffset = Math.max(0L, offset);
                byte[] buf = new byte[safeLen];
                int totalRead = -1;

                // Fast O(1) random-access seek via FileChannel for local/SAF files (avoids O(n^2) skip on large videos)
                try (AssetFileDescriptor afd = getContentResolver().openAssetFileDescriptor(uri, "r")) {
                    if (afd != null) {
                        long startOffset = Math.max(0L, afd.getStartOffset());
                        try (FileInputStream fis = new FileInputStream(afd.getFileDescriptor())) {
                            FileChannel channel = fis.getChannel();
                            channel.position(startOffset + safeOffset);
                            ByteBuffer bb = ByteBuffer.wrap(buf);
                            int readSum = 0;
                            while (readSum < safeLen) {
                                int n = channel.read(bb);
                                if (n <= 0) break;
                                readSum += n;
                            }
                            totalRead = readSum;
                        }
                    }
                } catch (Exception ignored) {
                    // Fall back to sequential InputStream for non-seekable virtual documents
                }

                if (totalRead < 0) {
                    try (InputStream in = getContentResolver().openInputStream(uri)) {
                        if (in == null) {
                            out.put("ok", false);
                            out.put("missing", true);
                            out.put("reason", "File was moved or deleted on Android");
                            return out.toString();
                        }
                        long remainingSkip = safeOffset;
                        while (remainingSkip > 0) {
                            long skipped = in.skip(remainingSkip);
                            if (skipped <= 0) break;
                            remainingSkip -= skipped;
                        }
                        totalRead = 0;
                        while (totalRead < safeLen) {
                            int n = in.read(buf, totalRead, safeLen - totalRead);
                            if (n <= 0) break;
                            totalRead += n;
                        }
                    }
                }

                out.put("ok", true);
                out.put("bytesRead", totalRead);
                out.put("base64", totalRead > 0 ? Base64.encodeToString(buf, 0, totalRead, Base64.NO_WRAP) : "");
                return out.toString();
            } catch (Exception e) {
                try {
                    out.put("ok", false);
                    out.put("missing", true);
                    out.put("reason", "Could not read shared file");
                } catch (Exception ignored) {}
                return out.toString();
            }
        }

        @JavascriptInterface
        public String openSharedFile(String sharedId) {
            JSONObject out = new JSONObject();
            try {
                JSONObject rec = sharedId != null ? sharedFileMap.get(sharedId) : null;
                if (rec == null) {
                    out.put("ok", false);
                    out.put("missing", true);
                    out.put("reason", "File reference unavailable");
                    return out.toString();
                }
                Uri uri = Uri.parse(rec.optString("uri", ""));
                if (!checkUriExists(uri)) {
                    out.put("ok", false);
                    out.put("missing", true);
                    out.put("reason", "File was moved or deleted");
                    return out.toString();
                }
                String safeMime = resolveSafeMimeType(rec.optString("name", "file"), rec.optString("mime", ""));
                runOnUiThread(() -> {
                    try {
                        Intent viewIntent = new Intent(Intent.ACTION_VIEW);
                        viewIntent.setDataAndType(uri, safeMime);
                        viewIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                        Intent chooser = Intent.createChooser(viewIntent, "Open with");
                        chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        startActivity(chooser);
                    } catch (Exception ignored) {}
                });
                out.put("ok", true);
                return out.toString();
            } catch (Exception e) {
                try {
                    out.put("ok", false);
                    out.put("reason", "Could not open file");
                } catch (Exception ignored) {}
                return out.toString();
            }
        }

        @JavascriptInterface
        public boolean removeSharedFile(String sharedId) {
            if (sharedId == null) return false;
            boolean removed = sharedFileMap.remove(sharedId) != null;
            if (removed) persistSharedFilesRegistry();
            return removed;
        }
    }

    private void loadSharedFilesRegistry() {
        try {
            SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
            String raw = prefs.getString(KEY_SHARED_FILES, "[]");
            JSONArray arr = new JSONArray(raw);
            for (int i = 0; i < arr.length(); i++) {
                JSONObject obj = arr.optJSONObject(i);
                if (obj != null && !obj.optString("sharedId", "").isEmpty()) {
                    sharedFileMap.put(obj.optString("sharedId"), obj);
                }
            }
        } catch (Exception ignored) {}
    }

    private void persistSharedFilesRegistry() {
        try {
            JSONArray arr = new JSONArray();
            int count = 0;
            for (JSONObject obj : sharedFileMap.values()) {
                arr.put(obj);
                if (++count >= MAX_TRACKED_SAVED_URIS) break;
            }
            SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
            prefs.edit().putString(KEY_SHARED_FILES, arr.toString()).apply();
        } catch (Exception ignored) {}
    }

    private JSONObject registerPersistentShareUri(Uri uri) {
        if (uri == null) return null;
        try {
            try {
                getContentResolver().takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
            } catch (Exception ignored) {}
            String name = "shared_file";
            long size = 0L;
            try (Cursor cursor = getContentResolver().query(uri, null, null, null, null)) {
                if (cursor != null && cursor.moveToFirst()) {
                    int nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                    int sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE);
                    if (nameIdx >= 0) {
                        String n = cursor.getString(nameIdx);
                        if (n != null && !n.trim().isEmpty()) name = n.trim();
                    }
                    if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) {
                        size = cursor.getLong(sizeIdx);
                    }
                }
            } catch (Exception ignored) {}
            String mime = getContentResolver().getType(uri);
            if (mime == null || mime.isEmpty()) mime = "application/octet-stream";
            String sharedId = UUID.randomUUID().toString();
            long now = System.currentTimeMillis();

            JSONObject stored = new JSONObject();
            stored.put("sharedId", sharedId);
            stored.put("uri", uri.toString());
            stored.put("name", name);
            stored.put("size", size);
            stored.put("mime", mime);
            stored.put("createdAt", now);
            sharedFileMap.put(sharedId, stored);
            persistSharedFilesRegistry();

            JSONObject publicInfo = new JSONObject();
            publicInfo.put("sharedId", sharedId);
            publicInfo.put("name", name);
            publicInfo.put("size", size);
            publicInfo.put("mime", mime);
            publicInfo.put("createdAt", now);
            return publicInfo;
        } catch (Exception e) {
            return null;
        }
    }

    private void notifyShareFilesPicked(JSONArray picked) {
        final String json = picked.toString();
        runOnUiThread(() -> {
            WebView webView = getBridge() != null ? getBridge().getWebView() : null;
            if (webView != null) {
                webView.evaluateJavascript(
                    "window.dispatchEvent(new CustomEvent('notejotter:files-picked', { detail: " + json + " }));",
                    null
                );
            }
        });
    }

    private final class NoteJotterLanBridge {
        private static final int DISCOVERY_PORT = 8433;
        private static final String DISCOVERY_PROBE = "NOTEJOTTER_DISCOVER_V1";

        @JavascriptInterface
        public String startHost() {
            return lanHostServer.start().toString();
        }

        @JavascriptInterface
        public boolean stopHost() {
            lanHostServer.stop();
            return true;
        }

        @JavascriptInterface
        public String getHostStatus() {
            JSONObject out = new JSONObject();
            try {
                out.put("running", lanHostServer.isRunning());
                out.put("ip", lanHostServer.getLocalLanIp());
                out.put("port", lanHostServer.getPort());
                out.put("pin", lanHostServer.getPin());
                out.put("hostToken", lanHostServer.getHostToken());
                out.put("clients", lanHostServer.getRemoteClientCount());
            } catch (Exception ignored) {}
            return out.toString();
        }

        @JavascriptInterface
        public String regenerateHostPin() {
            return lanHostServer.regeneratePin();
        }

        @JavascriptInterface
        public boolean kickHostDevice(String targetDeviceId) {
            return lanHostServer.kickDevice(targetDeviceId);
        }

        @JavascriptInterface
        public String discoverHosts(int timeoutMs) {
            int clampedTimeout = Math.max(300, Math.min(timeoutMs > 0 ? timeoutMs : 900, 2500));
            JSONArray results = new JSONArray();
            Set<String> seenIps = new HashSet<>();
            DatagramSocket socket = null;
            try {
                socket = new DatagramSocket();
                socket.setBroadcast(true);
                byte[] probeBytes = DISCOVERY_PROBE.getBytes(StandardCharsets.UTF_8);

                // Send to global broadcast + each active IPv4 interface's directed subnet broadcast
                Set<InetAddress> targets = new HashSet<>();
                try {
                    targets.add(InetAddress.getByName("255.255.255.255"));
                } catch (Exception ignored) {}
                try {
                    Enumeration<NetworkInterface> ifaces = NetworkInterface.getNetworkInterfaces();
                    while (ifaces != null && ifaces.hasMoreElements()) {
                        NetworkInterface ni = ifaces.nextElement();
                        if (!ni.isUp() || ni.isLoopback()) continue;
                        for (InterfaceAddress ia : ni.getInterfaceAddresses()) {
                            InetAddress bcast = ia.getBroadcast();
                            if (bcast != null) targets.add(bcast);
                        }
                    }
                } catch (Exception ignored) {}

                for (InetAddress target : targets) {
                    try {
                        DatagramPacket sendPacket = new DatagramPacket(
                            probeBytes,
                            probeBytes.length,
                            target,
                            DISCOVERY_PORT
                        );
                        socket.send(sendPacket);
                    } catch (Exception ignored) {}
                }

                long deadline = System.currentTimeMillis() + clampedTimeout;
                byte[] buf = new byte[1024];
                while (System.currentTimeMillis() < deadline && results.length() < 12) {
                    int remaining = (int) Math.max(50, deadline - System.currentTimeMillis());
                    socket.setSoTimeout(remaining);
                    DatagramPacket recv = new DatagramPacket(buf, buf.length);
                    try {
                        socket.receive(recv);
                    } catch (SocketTimeoutException ste) {
                        break;
                    }
                    String text = new String(recv.getData(), 0, recv.getLength(), StandardCharsets.UTF_8).trim();
                    try {
                        JSONObject obj = new JSONObject(text);
                        if (!"NoteJotter".equals(obj.optString("app"))) continue;
                        String senderIp = recv.getAddress() != null ? recv.getAddress().getHostAddress() : "";
                        String ip = (senderIp != null && !senderIp.isEmpty()) ? senderIp : obj.optString("ip", "");
                        int port = obj.optInt("port", 8432);
                        String name = obj.optString("name", "Windows PC");
                        if (ip.isEmpty() || port < 1 || port > 65535 || seenIps.contains(ip)) continue;
                        seenIps.add(ip);
                        JSONObject hostObj = new JSONObject();
                        hostObj.put("ip", ip);
                        hostObj.put("port", port);
                        hostObj.put("name", name.length() > 48 ? name.substring(0, 48) : name);
                        results.put(hostObj);
                    } catch (Exception ignored) {}
                }
            } catch (Exception ignored) {
            } finally {
                if (socket != null) {
                    try { socket.close(); } catch (Exception ignored) {}
                }
            }
            return results.toString();
        }

        @JavascriptInterface
        public void recognizeTextBase64(String requestId, String base64Data) {
            final String safeReqId = requestId == null ? "" : requestId.trim();
            if (base64Data == null || base64Data.isEmpty()) {
                dispatchOcrResult(safeReqId, false, "", "Empty image");
                return;
            }
            if (base64Data.length() > 10 * 1024 * 1024) {
                dispatchOcrResult(safeReqId, false, "", "Image too large");
                return;
            }
            try {
                String clean = base64Data;
                int commaIdx = clean.indexOf(',');
                if (commaIdx >= 0) {
                    clean = clean.substring(commaIdx + 1);
                }
                byte[] decoded = Base64.decode(clean, Base64.DEFAULT);
                Bitmap bitmap = BitmapFactory.decodeByteArray(decoded, 0, decoded.length);
                if (bitmap == null) {
                    dispatchOcrResult(safeReqId, false, "", "Could not decode image");
                    return;
                }
                InputImage image = InputImage.fromBitmap(bitmap, 0);
                TextRecognizer recognizer = TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS);
                recognizer
                    .process(image)
                    .addOnSuccessListener(visionText -> {
                        try {
                            String extracted = visionText != null && visionText.getText() != null
                                ? visionText.getText().trim()
                                : "";
                            dispatchOcrResult(safeReqId, true, extracted, "");
                        } finally {
                            try { recognizer.close(); } catch (Exception ignored) {}
                            try { bitmap.recycle(); } catch (Exception ignored) {}
                        }
                    })
                    .addOnFailureListener(err -> {
                        try {
                            String msg = err != null && err.getMessage() != null
                                ? err.getMessage()
                                : "Text recognition failed";
                            dispatchOcrResult(safeReqId, false, "", msg);
                        } finally {
                            try { recognizer.close(); } catch (Exception ignored) {}
                            try { bitmap.recycle(); } catch (Exception ignored) {}
                        }
                    });
            } catch (Throwable t) {
                dispatchOcrResult(safeReqId, false, "", "OCR failed: " + t.getMessage());
            }
        }
    }

    private void dispatchOcrResult(String requestId, boolean ok, String text, String error) {
        try {
            JSONObject payload = new JSONObject();
            payload.put("requestId", requestId);
            payload.put("ok", ok);
            payload.put("text", text == null ? "" : text);
            payload.put("error", error == null ? "" : error);
            final String js =
                "window.dispatchEvent(new CustomEvent('notejotter:ocr-result', { detail: " +
                payload.toString() +
                " }));";
            runOnUiThread(() -> {
                try {
                    if (getBridge() != null && getBridge().getWebView() != null) {
                        getBridge().getWebView().evaluateJavascript(js, null);
                    }
                } catch (Exception ignored) {}
            });
        } catch (Exception ignored) {}
    }

    private static boolean isTrustedGitHubHost(String rawUrl) {
        try {
            URL u = new URL(rawUrl);
            if (!"https".equalsIgnoreCase(u.getProtocol())) return false;
            String h = u.getHost() == null ? "" : u.getHost().toLowerCase(Locale.US);
            return "github.com".equals(h)
                || "objects.githubusercontent.com".equals(h)
                || "release-assets.githubusercontent.com".equals(h)
                || "github-releases.githubusercontent.com".equals(h);
        } catch (Exception e) {
            return false;
        }
    }

    private void emitAndroidUpdateState(
        String status,
        String latestVersion,
        String releaseUrl,
        String downloadUrl,
        String downloadPath,
        int percent,
        long downloadedBytes,
        long totalBytes,
        long speedBytesPerSec,
        long etaSeconds,
        String message
    ) {
        try {
            JSONObject obj = new JSONObject();
            obj.put("status", status);
            obj.put("version", getInstalledVersionName());
            obj.put("latestVersion", latestVersion == null ? "" : latestVersion);
            obj.put("releaseUrl", releaseUrl == null ? "" : releaseUrl);
            obj.put("downloadUrl", downloadUrl == null ? "" : downloadUrl);
            obj.put("downloadPath", downloadPath == null ? "" : downloadPath);
            obj.put("downloadPercent", percent);
            obj.put("downloadedBytes", downloadedBytes);
            obj.put("totalBytes", totalBytes);
            obj.put("speedBytesPerSec", speedBytesPerSec);
            if (etaSeconds >= 0) {
                obj.put("etaSeconds", etaSeconds);
            } else {
                obj.put("etaSeconds", JSONObject.NULL);
            }
            obj.put("message", message == null ? "" : message);
            obj.put("restartRequired", false);
            String json = obj.toString();
            lastApkUpdateJson = json;
            final String js =
                "window.dispatchEvent(new CustomEvent('android-app-update-state', { detail: " +
                json +
                " }));";
            runOnUiThread(() -> {
                try {
                    if (getBridge() != null && getBridge().getWebView() != null) {
                        getBridge().getWebView().evaluateJavascript(js, null);
                    }
                } catch (Exception ignored) {}
            });
        } catch (Exception ignored) {}
    }

    private String getInstalledVersionName() {
        try {
            PackageInfo info = getPackageManager().getPackageInfo(getPackageName(), 0);
            return info.versionName != null ? info.versionName : "1.0.0";
        } catch (Exception e) {
            return "1.0.0";
        }
    }

    private void resumePendingApkInstallIfAllowed() {
        String pending = pendingInstallApkPath;
        if (pending == null || pending.isEmpty()) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !getPackageManager().canRequestPackageInstalls()) {
            return;
        }
        File f = new File(pending);
        pendingInstallApkPath = "";
        if (f.exists() && f.isFile()) {
            installApkFile(f);
        }
    }

    private void installApkFile(File apkFile) {
        if (apkFile == null || !apkFile.exists()) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !getPackageManager().canRequestPackageInstalls()) {
            pendingInstallApkPath = apkFile.getAbsolutePath();
            emitAndroidUpdateState(
                "downloaded",
                "",
                "",
                "",
                apkFile.getAbsolutePath(),
                100,
                apkFile.length(),
                apkFile.length(),
                0,
                -1,
                "Allow 'Install unknown apps' for NoteJotter, then return to install."
            );
            runOnUiThread(() -> {
                try {
                    Intent settingsIntent = new Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getPackageName())
                    );
                    settingsIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(settingsIntent);
                } catch (Exception ignored) {}
            });
            return;
        }
        runOnUiThread(() -> {
            try {
                Uri contentUri = FileProvider.getUriForFile(
                    MainActivity.this,
                    getPackageName() + ".fileprovider",
                    apkFile
                );
                Intent installIntent = new Intent(Intent.ACTION_VIEW);
                installIntent.setDataAndType(contentUri, "application/vnd.android.package-archive");
                installIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(installIntent);
            } catch (Exception err) {
                emitAndroidUpdateState(
                    "error",
                    "",
                    "",
                    "",
                    "",
                    0,
                    0,
                    0,
                    0,
                    -1,
                    "Could not open Android installer: " + err.getMessage()
                );
            }
        });
    }

    private final class AndroidUpdaterBridge {
        @JavascriptInterface
        public String getVersion() {
            return getInstalledVersionName();
        }

        @JavascriptInterface
        public String getState() {
            return lastApkUpdateJson;
        }

        @JavascriptInterface
        public void openUrl(String url) {
            if (url == null || !isTrustedGitHubHost(url)) return;
            runOnUiThread(() -> {
                try {
                    Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                    i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(i);
                } catch (Exception ignored) {}
            });
        }

        @JavascriptInterface
        public void cancelDownload() {
            cancelApkDownloadRequested = true;
        }

        @JavascriptInterface
        public void installDownloadedApk() {
            String path = downloadedApkPath;
            if (path == null || path.isEmpty()) return;
            File f = new File(path);
            if (f.exists() && f.isFile()) {
                installApkFile(f);
            }
        }

        @JavascriptInterface
        public void downloadAndInstall(String downloadUrl, String latestVersion, String releaseUrl) {
            if (isApkDownloadRunning) return;
            final String safeUrl = downloadUrl == null ? "" : downloadUrl.trim();
            final String safeVer = latestVersion == null ? "latest" : latestVersion.replaceAll("[^0-9A-Za-z._-]", "");
            final String safeRelUrl = releaseUrl == null ? "" : releaseUrl.trim();

            if (!isTrustedGitHubHost(safeUrl)) {
                emitAndroidUpdateState("error", safeVer, safeRelUrl, safeUrl, "", 0, 0, 0, 0, -1, "Blocked untrusted update URL");
                return;
            }

            isApkDownloadRunning = true;
            cancelApkDownloadRequested = false;

            new Thread(() -> {
                File partFile = null;
                HttpURLConnection conn = null;
                try {
                    File updatesDir = new File(getCacheDir(), "updates");
                    if (!updatesDir.exists()) updatesDir.mkdirs();
                    File[] oldFiles = updatesDir.listFiles();
                    if (oldFiles != null) {
                        for (File old : oldFiles) {
                            try { old.delete(); } catch (Exception ignored) {}
                        }
                    }

                    File finalFile = new File(updatesDir, "NoteJotter-" + (safeVer.isEmpty() ? "latest" : safeVer) + ".apk");
                    partFile = new File(updatesDir, finalFile.getName() + ".part");

                    emitAndroidUpdateState("downloading", safeVer, safeRelUrl, safeUrl, "", 0, 0, 0, 0, -1, "Connecting...");

                    String currentUrl = safeUrl;
                    int hops = 0;
                    while (hops < 10) {
                        if (!isTrustedGitHubHost(currentUrl)) {
                            throw new SecurityException("Blocked untrusted redirect");
                        }
                        conn = (HttpURLConnection) new URL(currentUrl).openConnection();
                        conn.setInstanceFollowRedirects(false);
                        conn.setConnectTimeout(15000);
                        conn.setReadTimeout(20000);
                        conn.setRequestProperty("User-Agent", "NoteJotter-Android/" + getInstalledVersionName());
                        conn.setRequestProperty("Accept", "application/octet-stream");
                        int code = conn.getResponseCode();
                        if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                            String loc = conn.getHeaderField("Location");
                            conn.disconnect();
                            conn = null;
                            if (loc == null || loc.isEmpty()) throw new Exception("Empty redirect");
                            currentUrl = new URL(new URL(currentUrl), loc).toString();
                            hops++;
                            continue;
                        }
                        if (code != 200) {
                            throw new Exception("HTTP " + code);
                        }
                        break;
                    }
                    if (conn == null) throw new Exception("Too many redirects");

                    long totalBytes = conn.getContentLengthLong();
                    long downloaded = 0;
                    long lastEmitTime = System.currentTimeMillis();
                    long lastEmitBytes = 0;
                    double smoothedSpeed = 0;

                    try (InputStream in = conn.getInputStream();
                         OutputStream out = new BufferedOutputStream(new FileOutputStream(partFile), 32768)) {
                        byte[] buf = new byte[16384];
                        int n;
                        while ((n = in.read(buf)) != -1) {
                            if (cancelApkDownloadRequested) {
                                throw new InterruptedException("Download canceled");
                            }
                            out.write(buf, 0, n);
                            downloaded += n;
                            long now = System.currentTimeMillis();
                            long dt = now - lastEmitTime;
                            if (dt >= 160 || (totalBytes > 0 && downloaded >= totalBytes)) {
                                double instSpeed = dt > 0 ? ((downloaded - lastEmitBytes) * 1000.0) / dt : 0;
                                smoothedSpeed = smoothedSpeed > 0 ? (smoothedSpeed * 0.65 + instSpeed * 0.35) : instSpeed;
                                long remaining = totalBytes > 0 ? Math.max(0, totalBytes - downloaded) : 0;
                                long eta = (smoothedSpeed > 1024 && remaining > 0) ? (long) Math.ceil(remaining / smoothedSpeed) : -1;
                                int pct = totalBytes > 0 ? (int) Math.min(99, (downloaded * 100L) / totalBytes) : 0;
                                lastEmitTime = now;
                                lastEmitBytes = downloaded;
                                emitAndroidUpdateState(
                                    "downloading",
                                    safeVer,
                                    safeRelUrl,
                                    safeUrl,
                                    "",
                                    pct,
                                    downloaded,
                                    totalBytes > 0 ? totalBytes : 0,
                                    (long) smoothedSpeed,
                                    eta,
                                    "Downloading update..."
                                );
                            }
                        }
                        out.flush();
                    }

                    if (totalBytes > 0 && downloaded != totalBytes) {
                        throw new Exception("Incomplete download");
                    }

                    // Verify ZIP/APK magic bytes (PK\x03\x04)
                    byte[] magic = new byte[4];
                    try (FileInputStream fis = new FileInputStream(partFile)) {
                        if (fis.read(magic) < 4 || magic[0] != 0x50 || magic[1] != 0x4B || magic[2] != 0x03 || magic[3] != 0x04) {
                            throw new Exception("Downloaded file is not a valid APK");
                        }
                    }

                    if (finalFile.exists()) finalFile.delete();
                    if (!partFile.renameTo(finalFile)) {
                        throw new Exception("Could not finalize APK file");
                    }
                    downloadedApkPath = finalFile.getAbsolutePath();
                    emitAndroidUpdateState(
                        "downloaded",
                        safeVer,
                        safeRelUrl,
                        safeUrl,
                        downloadedApkPath,
                        100,
                        finalFile.length(),
                        finalFile.length(),
                        0,
                        -1,
                        "Ready to install"
                    );
                    installApkFile(finalFile);
                } catch (InterruptedException canceled) {
                    if (partFile != null && partFile.exists()) {
                        try { partFile.delete(); } catch (Exception ignored) {}
                    }
                    emitAndroidUpdateState("idle", safeVer, safeRelUrl, safeUrl, "", 0, 0, 0, 0, -1, "");
                } catch (Throwable err) {
                    if (partFile != null && partFile.exists()) {
                        try { partFile.delete(); } catch (Exception ignored) {}
                    }
                    String msg = err.getMessage() != null ? err.getMessage() : "Download failed";
                    emitAndroidUpdateState("error", safeVer, safeRelUrl, safeUrl, "", 0, 0, 0, 0, -1, msg);
                } finally {
                    if (conn != null) {
                        try { conn.disconnect(); } catch (Exception ignored) {}
                    }
                    isApkDownloadRunning = false;
                    cancelApkDownloadRequested = false;
                }
            }, "NoteJotter-APK-Updater").start();
        }
    }
}
