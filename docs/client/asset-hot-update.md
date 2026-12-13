# Client asset hot update (Android)

The Android App is a Capacitor shell: the built web client (`client/dist`) is copied
into the APK by `cap sync` and served from `assets/public`. Changing one screen
therefore used to require a full APK release.

This document describes the replacement path: **signed asset bundles** that the App
downloads, verifies and serves instead of the assets inside the APK. Native code,
plugins, permissions and the WebView shell still require a real APK; pure web-layer
changes (layout, copy, interaction logic) do not.

## Pieces

| Piece | File |
| --- | --- |
| Packer / signer / feed | `scripts/pack-client-assets.mjs` |
| Packer tests | `scripts/pack-client-assets.node-test.mjs` |
| Web-layer controller | `client/src/asset-updates.ts` |
| Controller tests | `client/tests/client-assets.test.ts` |
| Native verify / stage / activate | `client/android/app/src/main/java/com/tarobot/client/ClientAssetStore.java` |
| Capacitor plugin | `client/android/app/src/main/java/com/tarobot/client/ClientAssetsPlugin.java` |
| Startup activation | `client/android/app/src/main/java/com/tarobot/client/MainActivity.java` (`applyActiveAssets`) |

## Bundle format

A bundle is one zip archive plus one manifest:

- `manifest.json` — canonical JSON (keys sorted, no whitespace). It lists **every**
  file of the complete bundle, not only the changed ones:

  ```json
  {
    "format": 1,
    "appId": "com.tarobot.client",
    "version": "1.9.1",
    "digest": "<sha256 of the file list>",
    "baseVersion": "1.9.0",
    "baseDigest": "<digest of 1.9.0>",
    "removed": ["assets/old.css"],
    "files": [{ "path": "index.html", "size": 1234, "sha256": "…" }]
  }
  ```

- `manifest.sig` — base64 RSA-SHA256 (PKCS#1 v1.5) signature over the exact
  `manifest.json` bytes.
- `<version>.zip` — deterministic archive (fixed timestamps, deflated, sorted
  entries). With `--base` it carries only files whose SHA-256 differs; otherwise it
  carries everything.

`digest` is SHA-256 over the sorted lines `path\nsha256\nsize\n` for every file. The
packer, the TypeScript side and the Android verifier all use that exact byte layout.

## Verification (device side)

All of this happens in `ClientAssetStore` against the key pinned in the APK, so a
compromised web layer cannot install anything:

1. `SHA256withRSA` over the manifest bytes with `res/raw/client_assets_pubkey`.
2. `format`, `appId`, and the optional `minAppVersionCode` / `maxAppVersionCode`
   range against the installed APK's version code.
3. If `baseVersion` is set, the installed base directory must exist and its
   `digest` must equal `baseDigest`.
4. Zip entries must be relative, `[A-Za-z0-9._/-]+`, without `..`; entry count and
   sizes are capped.
5. Files listed in `removed` and any file not in the manifest are deleted, so the
   installed tree is exactly the manifest.
6. Every file is re-hashed (size + SHA-256) and the bundle digest is recomputed.
7. Only then does the staging directory become `versions/<version>`.

Without a pinned key the plugin reports `configured: false` and does nothing, so a
build without signing material cannot activate bundles.

## Activation and rollback

- `activate` writes `client-assets/active.json` and calls
  `Bridge.setServerBasePath(<bundle dir>)`, which re-points Capacitor's local server
  and reloads the WebView.
- On every cold start `MainActivity.applyActiveAssets()` re-verifies the active
  bundle and serves it; if any file no longer matches, the state is dropped and the
  APK assets are used.
- `rollback` deletes the state and calls `setServerAssetPath("public")`.
- Installing a new APK is also an implicit rollback: the bundle was built for a
  specific version-code range, and a mismatched range is refused.
- `versions/` keeps the active bundle plus two older ones for debugging; older ones
  are pruned automatically.

## Publishing

```sh
node scripts/build-client.mjs            # or: npm --prefix client run build
node scripts/pack-client-assets.mjs \
  --dist client/dist --out release-assets \
  --version 1.9.1 --app-version-code 2026120801 \
  --key <private-key.pem> \
  --base release-assets/previous/manifest.json \
  --base-url https://<host>/client-assets \
  --notes "…"
```

Outputs `client-assets-<version>.zip`, `manifest.json`, `manifest.sig` and
`latest.json`. Upload all four; the App reads `latest.json`, downloads the archive
and hands bytes to the native plugin.

Key material: generate once with

```sh
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out client-assets.pem
openssl pkey -in client-assets.pem -pubout -out client_assets_pubkey.pem
```

Keep the private key outside Git (Infisical). Drop the public key into
`client/android/app/src/main/res/raw/client_assets_pubkey.pem` at build time; the
committed build has no key, so the feature stays off.

## This distribution's channel

The Android App does not use the GitHub release path for the web layer. It reads a
signed feed published on the local static channel:

```
https://8790.test.dxkj.online/client-assets/latest.json   (reverse proxy, primary)
http://192.168.0.144:8790/client-assets/latest.json       (LAN, fallback)
```

Every project host on that machine is mirrored by `srv-tencent-16963` at
`https://<port>.test.dxkj.online/`, so the same directory is reachable off the local
network over TLS. The feed fetch tries the proxy first and falls back to the LAN
address; bundle URLs are absolute and always follow whichever feed answered.

- `client/src/client-assets.ts` holds both addresses (`CLIENT_ASSETS_FEEDS`).
  `VITE_CLIENT_ASSETS_FEED` overrides them at build time, and a value saved in the App
  overrides everything.
- `client/src/client-assets-auto.ts` checks the feed 1.5 s after launch, at most once
  per six hours, stages a newer bundle natively and activates it (one WebView reload).
  The settings panel keeps the manual check and the rollback button.
- Publishing needs two platform allowances that a bundle cannot add itself: the feed
  origins in `client/scripts/mobile-csp.mjs` (`connect-src`) and cleartext for the LAN
  host in `android/.../res/xml/network_security_config.xml`. A different feed host
  must be added to both.
- Static files live on `srv-deepin-97` in a publisher-owned assets directory, served on
  port 8790 by a small `http.server` wrapper that cron restarts at boot. The proxy
  mapping is what publishes that port to `https://8790.test.dxkj.online/`.

Release flow for the web layer:

1. `npm --prefix client run build`.
2. Pack with the **previous** published `manifest.json` as `--base` once a bundle is
   already active on the device; the archive then carries only changed files and
   applies on top of `versions/<baseVersion>`, which must still exist on the phone.
   A device with only the APK assets has no base directory, so the first bundle after
   an APK install must be a full one (no `--base`).
3. Upload `client-assets-<version>.zip`, `manifest.json`, `manifest.sig` and
   `latest.json` to the static directory, keeping the previous `manifest.json` as the
   next base.

`versions/` keeps the active bundle plus two older ones, so the last two deltas stay
installable; a full bundle is required if the device has rolled back to the APK.

## Deliberate limits

- Android only for now. iOS needs its own startup hook and review of the App Store
  policy on downloaded code.
- No staged rollout, no per-device pinning, no signature of the archive itself: the
  manifest signature plus the per-file hash check covers integrity.
- A bundle cannot change native behaviour. Anything that touches plugins, the
  WebView host or permissions must ship as an APK.

## Verification status

- `scripts/pack-client-assets.node-test.mjs` — passing.
- `client/tests/client-assets.test.ts` — logic covered by the Vitest suite.
- Android: `:app:assembleDebug` with the pinned key succeeds (version code
  2026121301, `raw/client_assets_pubkey` present in the APK). Publishing, the LAN
  feed, the manifest signature and all 1043 file hashes were verified against the
  live channel; an on-device activation round-trip still needs a physical phone.
