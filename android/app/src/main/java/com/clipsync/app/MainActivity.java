package com.clipsync.app;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import android.content.res.AssetFileDescriptor;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.MimeTypeMap;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.content.FileProvider;
import com.getcapacitor.BridgeActivity;
import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.net.URLDecoder;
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

    private static final Set<String> DANGEROUS_EXTENSIONS = new HashSet<>();
    static {
        DANGEROUS_EXTENSIONS.add("html");
        DANGEROUS_EXTENSIONS.add("htm");
        DANGEROUS_EXTENSIONS.add("xhtml");
        DANGEROUS_EXTENSIONS.add("svg");
        DANGEROUS_EXTENSIONS.add("js");
        DANGEROUS_EXTENSIONS.add("mjs");
        DANGEROUS_EXTENSIONS.add("apk");
        DANGEROUS_EXTENSIONS.add("dex");
        DANGEROUS_EXTENSIONS.add("jar");
        DANGEROUS_EXTENSIONS.add("sh");
        DANGEROUS_EXTENSIONS.add("bat");
        DANGEROUS_EXTENSIONS.add("exe");
    }

    private final Map<String, PendingSave> pendingSaves = new ConcurrentHashMap<>();
    private final Set<String> allowedSavedUris = ConcurrentHashMap.newKeySet();
    private ActivityResultLauncher<Intent> folderPickerLauncher;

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

        super.onCreate(savedInstanceState);
        loadAllowedSavedUris();

        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView != null) {
            // Allow plain local Wi-Fi (ws://192.168.x.x) in DEBUG builds only so
            // developers/GitHub APK users can test offline LAN alongside https:// rooms.
            // Play Store RELEASE builds keep strict HTTPS/WSS-only mixed-content blocking.
            boolean isDebuggable = (getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
            if (isDebuggable) {
                webView.getSettings().setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
            }

            // Native chunked file saver, folder picker & viewer bridge (zero storage permissions needed)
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
                String safeMime = resolveSafeMimeType(fileName, hintedMime);
                runOnUiThread(() -> {
                    try {
                        Intent viewIntent = new Intent(Intent.ACTION_VIEW);
                        viewIntent.setDataAndType(uri, safeMime);
                        viewIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                        Intent chooser = Intent.createChooser(viewIntent, "Open with");
                        chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        startActivity(chooser);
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
    }
}
