package com.tarobot.client;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.security.PublicKey;
import org.json.JSONObject;

/**
 * Stages, activates and rolls back signed web-asset bundles.
 *
 * <p>JavaScript only moves bytes: it downloads the archive and manifest into the app
 * cache, then hands them here. Signature, file hashes and the app version gate are
 * verified in this process against the key pinned inside the APK, so a compromised
 * web layer cannot install a bundle of its own.
 */
@CapacitorPlugin(name = "TaroBotClientAssets")
public class ClientAssetsPlugin extends Plugin {
    private static final String BUNDLED_ASSETS = "public";

    private PublicKey key() { return ClientAssetStore.pinnedKey(getContext()); }

    private JSObject failure(String code) {
        JSObject result = new JSObject();
        result.put("ok", false);
        result.put("error", code);
        return result;
    }

    @PluginMethod
    public void status(PluginCall call) {
        JSObject result = new JSObject();
        PublicKey key = key();
        result.put("configured", key != null);
        result.put("appVersionCode", ClientAssetStore.appVersionCode(getContext()));
        String versionName = ClientAssetStore.appVersionName(getContext());
        if (!versionName.isEmpty()) result.put("appVersion", versionName);
        JSONObject active = ClientAssetStore.readActive(getContext());
        if (active != null) {
            result.put("activeVersion", active.optString("version", ""));
            result.put("activeAt", active.optLong("activatedAt", 0));
        } else {
            result.put("activeVersion", "");
            result.put("activeAt", 0);
        }
        result.put("serverBasePath", getBridge() != null ? getBridge().getServerBasePath() : "");
        call.resolve(result);
    }

    @PluginMethod
    public void stage(PluginCall call) {
        String archivePath = call.getString("archive");
        String manifestJson = call.getString("manifest");
        String signature = call.getString("signature");
        if (archivePath == null || manifestJson == null || signature == null) {
            call.reject("client_assets_missing_input");
            return;
        }
        File archive = new File(archivePath);
        try {
            if (!archive.isFile()) { call.resolve(failure("client_assets_missing_archive")); return; }
            File installed = ClientAssetStore.install(getContext(), archive, manifestJson, signature, key());
            JSObject result = new JSObject();
            result.put("ok", true);
            result.put("version", installed.getName());
            result.put("path", installed.getAbsolutePath());
            call.resolve(result);
        } catch (ClientAssetStore.BundleException error) {
            call.resolve(failure(error.getMessage()));
        } catch (Exception error) {
            call.resolve(failure("client_assets_stage_failed"));
        }
    }

    @PluginMethod
    public void activate(PluginCall call) {
        String version = call.getString("version");
        if (version == null) { call.reject("client_assets_missing_version"); return; }
        try {
            ClientAssetStore.activate(getContext(), version);
            File dir = ClientAssetStore.activeDirectory(getContext());
            if (dir == null) { call.resolve(failure("client_assets_inactive")); return; }
            // hostFiles + reload; the bundle can be rolled back without touching the APK.
            getBridge().setServerBasePath(dir.getAbsolutePath());
            JSObject result = new JSObject();
            result.put("ok", true);
            result.put("version", version);
            call.resolve(result);
        } catch (Exception error) {
            call.resolve(failure("client_assets_activate_failed"));
        }
    }

    @PluginMethod
    public void rollback(PluginCall call) {
        try {
            ClientAssetStore.rollback(getContext());
            getBridge().setServerAssetPath(BUNDLED_ASSETS);
            JSObject result = new JSObject();
            result.put("ok", true);
            result.put("version", "");
            call.resolve(result);
        } catch (Exception error) {
            call.resolve(failure("client_assets_rollback_failed"));
        }
    }

    /** Copies the archive bytes the web layer downloaded into the app cache. */
    @PluginMethod
    public void writeArchive(PluginCall call) {
        String name = call.getString("name");
        String base64 = call.getString("data");
        if (name == null || base64 == null) { call.reject("client_assets_missing_input"); return; }
        try {
            File dir = new File(getContext().getCacheDir(), "client-assets");
            if (!dir.isDirectory() && !dir.mkdirs()) { call.resolve(failure("client_assets_write_failed")); return; }
            File target = new File(dir, name.replaceAll("[^A-Za-z0-9._-]", "_"));
            byte[] bytes = android.util.Base64.decode(base64, android.util.Base64.DEFAULT);
            try (java.io.FileOutputStream output = new java.io.FileOutputStream(target)) { output.write(bytes); }
            JSObject result = new JSObject();
            result.put("ok", true);
            result.put("path", target.getAbsolutePath());
            call.resolve(result);
        } catch (Exception error) {
            call.resolve(failure("client_assets_write_failed"));
        }
    }
}
