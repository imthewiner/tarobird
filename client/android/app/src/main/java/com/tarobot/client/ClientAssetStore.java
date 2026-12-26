package com.tarobot.client;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.util.Base64;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.PublicKey;
import java.security.Signature;
import java.security.spec.X509EncodedKeySpec;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.regex.Pattern;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Signed web-asset bundles that can replace the assets compiled into the APK.
 *
 * <p>A bundle is a zip archive plus a manifest listing every file of the complete
 * bundle with its size and SHA-256. Bundles may be delta archives: they carry only
 * the files that changed since {@code baseVersion}, and are applied on top of that
 * installed version before every file is re-hashed. Either way the manifest is
 * signed with the pinned key and verified before anything is activated.
 *
 * <p>Activation writes {@code active.json} and points Capacitor's local server at
 * the bundle directory. A new APK install wins over a bundle: {@link #applyActive}
 * re-verifies the pinned files and silently falls back to bundled assets.
 */
final class ClientAssetStore {
    static final int FORMAT = 1;
    static final String APP_ID = "com.tarobot.client";
    static final String PUBKEY_RESOURCE = "client_assets_pubkey";
    static final Pattern SAFE_PATH = Pattern.compile("[A-Za-z0-9._/-]+");
    static final int MAX_ENTRIES = 8_000;
    static final long MAX_FILE_BYTES = 64L * 1024 * 1024;
    static final long MAX_BUNDLE_BYTES = 256L * 1024 * 1024;

    static final class BundleException extends Exception {
        BundleException(String message) { super(message); }
    }

    static final class FileEntry {
        final String path;
        final long size;
        final String sha256;
        FileEntry(String path, long size, String sha256) { this.path = path; this.size = size; this.sha256 = sha256; }
    }

    private ClientAssetStore() {}

    static File root(Context context) { return new File(context.getFilesDir(), "client-assets"); }
    static File versionsDir(Context context) { return new File(root(context), "versions"); }
    static File activeFile(Context context) { return new File(root(context), "active.json"); }
    static File versionDir(Context context, String version) { return new File(versionsDir(context), version); }

    static long appVersionCode(Context context) {
        try {
            PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            // API 24 cannot read longVersionCode directly; androidx keeps both floors working.
            return androidx.core.content.pm.PackageInfoCompat.getLongVersionCode(info);
        } catch (PackageManager.NameNotFoundException error) {
            return 0;
        }
    }

    static String appVersionName(Context context) {
        try {
            PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            return info.versionName == null ? "" : info.versionName.trim();
        } catch (PackageManager.NameNotFoundException error) {
            return "";
        }
    }

    /** Treats absent, JSON null and legacy literal "null" as no value. */
    private static String optionalText(JSONObject object, String name) {
        Object value = object.opt(name);
        if (value == null || value == JSONObject.NULL) return "";
        String text = String.valueOf(value).trim();
        return "null".equals(text) ? "" : text;
    }

    /** Pinned RSA public key from {@code res/raw/client_assets_pubkey}; null when the build has none. */
    static PublicKey pinnedKey(Context context) {
        int id = context.getResources().getIdentifier(PUBKEY_RESOURCE, "raw", context.getPackageName());
        if (id == 0) return null;
        try (InputStream input = context.getResources().openRawResource(id)) {
            String pem = new String(readAll(input), StandardCharsets.US_ASCII);
            String body = pem.replaceAll("-----(BEGIN|END) PUBLIC KEY-----", "").replaceAll("\\s", "");
            byte[] der = Base64.decode(body, Base64.DEFAULT);
            return KeyFactory.getInstance("RSA").generatePublic(new X509EncodedKeySpec(der));
        } catch (Exception error) {
            return null;
        }
    }

    static String sha256Hex(byte[] bytes) throws Exception {
        return toHex(MessageDigest.getInstance("SHA-256").digest(bytes));
    }

    static String sha256Hex(File file) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (InputStream input = new FileInputStream(file)) {
            byte[] buffer = new byte[64 * 1024];
            int read;
            while ((read = input.read(buffer)) > 0) digest.update(buffer, 0, read);
        }
        return toHex(digest.digest());
    }

    static String toHex(byte[] bytes) {
        StringBuilder out = new StringBuilder(bytes.length * 2);
        for (byte value : bytes) out.append(Character.forDigit((value >> 4) & 0xf, 16)).append(Character.forDigit(value & 0xf, 16));
        return out.toString();
    }

    /** SHA-256 over the sorted {@code path\nsha256\nsize\n} lines, matching the packer. */
    static String bundleDigest(List<FileEntry> files) throws Exception {
        List<FileEntry> sorted = new ArrayList<>(files);
        Collections.sort(sorted, Comparator.comparing(entry -> entry.path));
        StringBuilder payload = new StringBuilder();
        for (FileEntry entry : sorted) payload.append(entry.path).append('\n').append(entry.sha256).append('\n').append(entry.size).append('\n');
        return sha256Hex(payload.toString().getBytes(StandardCharsets.UTF_8));
    }

    static boolean verifyManifest(byte[] manifest, byte[] signature, PublicKey key) {
        if (key == null) return false;
        try {
            Signature verifier = Signature.getInstance("SHA256withRSA");
            verifier.initVerify(key);
            verifier.update(manifest);
            return verifier.verify(signature);
        } catch (Exception error) {
            return false;
        }
    }

    static List<FileEntry> readFiles(JSONObject manifest) throws Exception {
        JSONArray array = manifest.getJSONArray("files");
        List<FileEntry> files = new ArrayList<>(array.length());
        Set<String> seen = new HashSet<>();
        for (int index = 0; index < array.length(); index++) {
            JSONObject item = array.getJSONObject(index);
            String path = item.getString("path");
            if (!safePath(path) || !seen.add(path)) throw new BundleException("client_assets_invalid_manifest");
            files.add(new FileEntry(path, item.getLong("size"), item.getString("sha256").toLowerCase()));
        }
        return files;
    }

    static boolean safePath(String path) {
        return path != null && SAFE_PATH.matcher(path).matches() && !path.startsWith("/") && !path.contains("..") && !path.endsWith("/");
    }

    /**
     * Verifies the manifest and materialises the complete bundle under
     * {@code versions/<version>}. Nothing becomes active here.
     */
    static File install(Context context, File archive, String manifestJson, String signatureB64, PublicKey key) throws Exception {
        if (key == null) throw new BundleException("client_assets_not_configured");
        if (appVersionCode(context) == 0) throw new BundleException("client_assets_unknown_version_code");
        long versionCode = appVersionCode(context);
        byte[] manifestBytes = manifestJson.getBytes(StandardCharsets.UTF_8);
        if (!verifyManifest(manifestBytes, Base64.decode(signatureB64, Base64.DEFAULT), key)) throw new BundleException("client_assets_invalid_signature");

        JSONObject manifest = new JSONObject(manifestJson);
        if (manifest.getInt("format") != FORMAT) throw new BundleException("client_assets_unsupported_format");
        if (!APP_ID.equals(manifest.optString("appId", APP_ID))) throw new BundleException("client_assets_wrong_app");
        if (manifest.has("minAppVersionCode") && versionCode < manifest.optLong("minAppVersionCode")) throw new BundleException("client_assets_app_too_old");
        if (manifest.has("maxAppVersionCode") && versionCode > manifest.optLong("maxAppVersionCode")) throw new BundleException("client_assets_app_too_new");

        String version = manifest.getString("version");
        if (!SAFE_PATH.matcher(version).matches()) throw new BundleException("client_assets_invalid_version");
        List<FileEntry> files = readFiles(manifest);
        Set<String> expected = new HashSet<>();
        for (FileEntry entry : files) expected.add(entry.path);

        File target = versionDir(context, version);
        if (target.isDirectory() && matches(target, files)) return target;

        File staging = new File(versionsDir(context), ".staging-" + version);
        delete(staging);
        if (!staging.mkdirs()) throw new BundleException("client_assets_staging_failed");
        try {
            String baseVersion = optionalText(manifest, "baseVersion");
            if (!baseVersion.isEmpty()) {
                File base = versionDir(context, baseVersion);
                JSONObject baseManifest = readManifest(context, baseVersion);
                if (baseManifest == null || !base.isDirectory()) throw new BundleException("client_assets_missing_base");
                String expectedBase = optionalText(manifest, "baseDigest");
                List<FileEntry> baseFiles = readFiles(baseManifest);
                if (!expectedBase.isEmpty() && !expectedBase.equals(bundleDigest(baseFiles))) throw new BundleException("client_assets_base_changed");
                copyTree(base, staging);
            }
            extract(archive, staging);
            JSONArray removed = manifest.optJSONArray("removed");
            if (removed != null) for (int index = 0; index < removed.length(); index++) delete(new File(staging, removed.getString(index)));
            pruneUnknown(staging, staging, expected);
            for (FileEntry entry : files) {
                File file = new File(staging, entry.path);
                if (!file.isFile() || file.length() != entry.size || !entry.sha256.equals(sha256Hex(file))) {
                    throw new BundleException("client_assets_file_mismatch:" + entry.path);
                }
            }
            if (!manifest.getString("digest").equals(bundleDigest(files))) throw new BundleException("client_assets_digest_mismatch");
            delete(target);
            if (!staging.renameTo(target)) throw new BundleException("client_assets_commit_failed");
            writeManifest(context, version, manifestJson);
            pruneVersions(context, version);
            return target;
        } finally {
            delete(staging);
        }
    }

    static void activate(Context context, String version) throws Exception {
        File dir = versionDir(context, version);
        if (!new File(dir, "index.html").isFile()) throw new BundleException("client_assets_missing_bundle");
        JSONObject state = new JSONObject();
        state.put("version", version);
        state.put("path", dir.getAbsolutePath());
        state.put("activatedAt", System.currentTimeMillis());
        writeActive(context, state);
    }

    static void rollback(Context context) { delete(activeFile(context)); }

    static JSONObject readActive(Context context) {
        File file = activeFile(context);
        if (!file.isFile()) return null;
        try (InputStream input = new FileInputStream(file)) {
            return new JSONObject(new String(readAll(input), StandardCharsets.UTF_8));
        } catch (Exception error) {
            return null;
        }
    }

    static void writeActive(Context context, JSONObject state) throws IOException {
        File file = activeFile(context);
        File parent = file.getParentFile();
        if (parent != null && !parent.isDirectory() && !parent.mkdirs()) throw new IOException("client_assets_state_failed");
        File temporary = new File(file.getParentFile(), "active.json.tmp");
        try (FileOutputStream output = new FileOutputStream(temporary)) { output.write(state.toString().getBytes(StandardCharsets.UTF_8)); }
        if (!temporary.renameTo(file)) throw new IOException("client_assets_state_failed");
    }

    /** Directory of the bundle to serve, or null to keep the assets inside the APK. */
    static File activeDirectory(Context context) {
        JSONObject state = readActive(context);
        if (state == null) return null;
        String version = state.optString("version", "");
        if (!SAFE_PATH.matcher(version).matches()) return null;
        File dir = versionDir(context, version);
        JSONObject manifest = readManifest(context, version);
        if (manifest == null || !new File(dir, "index.html").isFile()) { rollback(context); return null; }
        try {
            if (!matches(dir, readFiles(manifest))) { rollback(context); return null; }
        } catch (Exception error) {
            rollback(context);
            return null;
        }
        return dir;
    }

    private static JSONObject readManifest(Context context, String version) {
        File file = new File(versionDir(context, version), "manifest.json");
        if (!file.isFile()) return null;
        try (InputStream input = new FileInputStream(file)) {
            return new JSONObject(new String(readAll(input), StandardCharsets.UTF_8));
        } catch (Exception error) {
            return null;
        }
    }

    private static void writeManifest(Context context, String version, String manifestJson) throws IOException {
        File dir = versionDir(context, version);
        if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("client_assets_manifest_failed");
        try (FileOutputStream output = new FileOutputStream(new File(dir, "manifest.json"))) {
            output.write(manifestJson.getBytes(StandardCharsets.UTF_8));
        }
    }

    private static boolean matches(File dir, List<FileEntry> files) throws Exception {
        for (FileEntry entry : files) {
            File file = new File(dir, entry.path);
            if (!file.isFile() || file.length() != entry.size || !entry.sha256.equals(sha256Hex(file))) return false;
        }
        return true;
    }

    private static void extract(File archive, File target) throws Exception {
        long total = 0;
        int count = 0;
        try (ZipInputStream zip = new ZipInputStream(new FileInputStream(archive))) {
            ZipEntry entry;
            while ((entry = zip.getNextEntry()) != null) {
                if (++count > MAX_ENTRIES) throw new BundleException("client_assets_too_many_entries");
                if (entry.isDirectory()) continue;
                String path = entry.getName();
                if (!safePath(path)) throw new BundleException("client_assets_unsafe_path");
                File file = new File(target, path);
                File parent = file.getParentFile();
                if (parent != null && !parent.isDirectory() && !parent.mkdirs()) throw new BundleException("client_assets_write_failed");
                long written = 0;
                try (FileOutputStream output = new FileOutputStream(file)) {
                    byte[] buffer = new byte[64 * 1024];
                    int read;
                    while ((read = zip.read(buffer)) > 0) {
                        written += read;
                        total += read;
                        if (written > MAX_FILE_BYTES || total > MAX_BUNDLE_BYTES) throw new BundleException("client_assets_too_large");
                        output.write(buffer, 0, read);
                    }
                }
            }
        }
    }

    private static void copyTree(File from, File to) throws Exception {
        File[] children = from.listFiles();
        if (children == null) return;
        for (File child : children) {
            File target = new File(to, child.getName());
            if (child.isDirectory()) {
                if (!target.mkdirs()) throw new BundleException("client_assets_write_failed");
                copyTree(child, target);
            } else {
                try (InputStream input = new FileInputStream(child); FileOutputStream output = new FileOutputStream(target)) {
                    byte[] buffer = new byte[64 * 1024];
                    int read;
                    while ((read = input.read(buffer)) > 0) output.write(buffer, 0, read);
                }
            }
        }
    }

    private static void pruneUnknown(File dir, File root, Set<String> expected) {
        File[] children = dir.listFiles();
        if (children == null) return;
        for (File child : children) {
            if (child.isDirectory()) {
                pruneUnknown(child, root, expected);
                File[] left = child.listFiles();
                if (left != null && left.length == 0) child.delete();
            } else {
                String relative = root.toURI().relativize(child.toURI()).getPath();
                if (!expected.contains(relative)) child.delete();
            }
        }
    }

    private static void pruneVersions(Context context, String keep) {
        File[] versions = versionsDir(context).listFiles();
        if (versions == null) return;
        List<File> dirs = new ArrayList<>();
        for (File dir : versions) if (dir.isDirectory() && !dir.getName().startsWith(".")) dirs.add(dir);
        Collections.sort(dirs, Comparator.comparingLong(File::lastModified).reversed());
        int kept = 0;
        for (File dir : dirs) {
            if (dir.getName().equals(keep)) continue;
            if (++kept > 2) delete(dir);
        }
    }

    static void delete(File file) {
        if (file == null || !file.exists()) return;
        File[] children = file.isDirectory() ? file.listFiles() : null;
        if (children != null) for (File child : children) delete(child);
        file.delete();
    }

    static byte[] readAll(InputStream input) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buffer = new byte[64 * 1024];
        int read;
        while ((read = input.read(buffer)) > 0) out.write(buffer, 0, read);
        return out.toByteArray();
    }
}
