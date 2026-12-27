# Client asset hot update (Android and Electron desktop)

The Android App is a Capacitor shell and the desktop App is an Electron shell. Both
ship the built web client (`client/dist`) with native code: in the APK under
`assets/public`, and in the desktop App inside `app.asar/dist`. Changing one screen
therefore used to require a native package release.

This document describes the replacement path: **signed asset bundles** that the App
downloads, verifies and serves instead of its built-in assets. Native code, plugins,
permissions, the Host and native desktop helpers still require a full App update;
pure web-layer changes (layout, copy, interaction logic) do not.

## Pieces

| Piece | File |
| --- | --- |
| Packer / signer / feed | `scripts/pack-client-assets.mjs` |
| Packer tests | `scripts/pack-client-assets.node-test.mjs` |
| Web-layer controller | `client/src/asset-updates.ts` |
| Controller tests | `client/tests/client-assets.test.ts` |
| Electron bridge wiring | `client/src/client-assets.ts`, `client/src/client-assets-auto.ts` |
| Android native store | `client/android/app/src/main/java/com/tarobot/client/ClientAssetStore.java` |
| Android Capacitor plugin | `client/android/app/src/main/java/com/tarobot/client/ClientAssetsPlugin.java` |
| Android startup activation | `client/android/app/src/main/java/com/tarobot/client/MainActivity.java` (`applyActiveAssets`) |
| Electron native store | `client/electron/client-assets.mjs` |
| Electron command routing | `client/electron/desktop-services.mjs`, `client/electron/contract.mjs` |
| Electron store tests | `client/electron/tests/client-assets.test.mjs` |

## Bundle format

A bundle is one zip archive plus one manifest:

- `manifest.json` is canonical JSON (keys sorted, no whitespace). It lists **every**
  file of the complete bundle, not only the changed ones:

  ```json
  {
    "format": 1,
    "appId": "com.tarobot.client",
    "version": "1.9.7",
    "digest": "<sha256 of the file list>",
    "baseVersion": "1.9.6",
    "baseDigest": "<digest of 1.9.6>",
    "removed": ["assets/old.css"],
    "files": [{ "path": "index.html", "size": 1234, "sha256": "..." }]
  }
  ```

  Optional `minAppVersionCode` / `maxAppVersionCode` gate Android APK builds.
  Optional `minAppVersion` / `maxAppVersion` gate desktop semantic App versions.
  Android ignores the desktop fields; the desktop shell ignores the version code.
- `manifest.sig` is a base64 RSA-SHA256 (PKCS#1 v1.5) signature over the exact
  `manifest.json` bytes.
- `<version>.zip` is a deterministic archive (fixed timestamps, deflated, sorted
  entries). With `--base` it carries only files whose SHA-256 differs; otherwise it
  carries everything.

`digest` is SHA-256 over the sorted lines `path\nsha256\nsize\n` for every file. The
packer, the TypeScript controller, the Android verifier and the Electron verifier
all use that exact byte layout.

`latest.json` carries the platform entries. Both shells read the same signed
manifest format; each verifies only its own platform gates. Semantic
`minAppVersion` / `maxAppVersion` bounds apply only to the desktop feed entry:
legacy Android shells do not report `appVersion` and would otherwise reject the
whole feed as `client_assets_invalid_feed`. Android uses its numeric APK version
code gates and the native plugin also reports `appVersion` for newer builds.

## Verification (device side)

All verification happens natively against a key pinned outside the web layer, so a
compromised web layer cannot install anything:

1. Verify `SHA256withRSA` over the exact manifest bytes.
   - Android: public key from `res/raw/client_assets_pubkey.pem`.
   - Electron: public key from `resources/native/client-assets-pubkey.pem`.
2. Check `format`, `appId`, format version and the platform App version gate.
   - Android: `minAppVersionCode` / `maxAppVersionCode` against the APK version code.
   - Electron: `minAppVersion` / `maxAppVersion` against the desktop App version.
3. If `baseVersion` is set, the base must still exist and its `digest` must equal
   `baseDigest`. Android uses `versions/<baseVersion>`. Electron accepts either a
   stored desktop version or built-in `app.asar/dist` whose digest matches, so a
   desktop App can bootstrap from its bundled frontend after a full update.
4. Zip entries must be relative, `[A-Za-z0-9._/-]+`, without `..`; entry count and
   sizes are capped (Electron additionally bounds compressed size and decompression).
5. Files listed in `removed` and any file not in the manifest are deleted, so the
   installed tree is exactly the manifest.
6. Every file is re-hashed (size + SHA-256) and the bundle digest is recomputed.
7. Only then does the staging directory become `versions/<version>`.

Without a pinned key both shells report `configured: false` and ignore the feature.

## Activation and rollback

- Android: `activate` writes `client-assets/active.json` and calls
  `Bridge.setServerBasePath(<bundle dir>)`, which re-points Capacitor's local server
  and reloads the WebView. On cold start `MainActivity.applyActiveAssets()`
  re-verifies the active bundle and falls back to the APK assets on mismatch.
  `rollback` deletes the state and calls `setServerAssetPath("public")`.
- Electron: `activate` writes `client-assets/active.json` under the App state
  directory, points the `tarobot://` handler at the verified version directory and
  reloads the owned window after the IPC reply. `initialize()` re-verifies the active
  bundle on cold start and removes a bad state. `rollback` deletes the state and
  reloads the built-in `app.asar/dist` assets.
- Installing a new APK or desktop App is an implicit fallback: an incompatible
  bundle is refused or dropped and the built-in assets are used.
- `versions/` keeps the active bundle plus two older ones for debugging and delta
  bases; older ones are pruned automatically.

## Publishing

```sh
node scripts/build-client.mjs            # or: npm --prefix client run build
node scripts/pack-client-assets.mjs \
  --dist client/dist --out release-assets \
  --version 1.9.7 --app-version-code 2026122501 --min-app-version-code 2026121301 \
  --min-app-version 1.9.0 \
  --key <private-key.pem> \
  --base release-assets/previous/manifest.json \
  --base-url https://<host>/client-assets \
  --notes "TaroBird 1.9.7 delta bundle"
```

Outputs `client-assets-<version>.zip`, `manifest.json`, `manifest.sig` and
`latest.json`. Upload all four; both shells read `latest.json`, download the archive
and hand the bytes to their native store.

Key material: generate once with

```sh
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out client-assets.pem
openssl pkey -in client-assets.pem -pubout -out client_assets_pubkey.pem
```

Keep the private key outside Git (owner key store / Infisical). Drop the public key
into `client/android/app/src/main/res/raw/client_assets_pubkey.pem` for Android and
pass it to Electron packaging with `TAROBOT_CLIENT_ASSETS_PUBLIC_KEY` (PEM content
or path) or place it at `client/electron/client-assets-pubkey.pem`; the packager
copies it to `resources/native/client-assets-pubkey.pem`. Both default files are
gitignored; a clean checkout without the key ships with the feature off.

## This distribution's channel

Both the Android and Electron Apps read a signed feed published on the local static
channel:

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
  per six hours, stages a newer bundle natively and activates it. The settings panel
  keeps the manual check and rollback button on Android and desktop.
- Publishing needs allowances a bundle cannot add itself:
  - Android: the feed origins in `client/scripts/mobile-csp.mjs` (`connect-src`) and
    cleartext for the LAN host in `android/.../res/xml/network_security_config.xml`.
  - Electron: the same two origins in `APP_CSP` (`assets.mjs`), plus the fixed
    `/client-assets/*` GET/HEAD/OPTIONS endpoint allowlist in `security.mjs`. Public
    HTTPS task-provider API calls from the trusted main frame are separately
    allowed for device-local offline task sources; all other external renderer
    requests remain cancelled. See [task providers](../task-providers.md#device-local-direct-provider-host-independent).
- Static files live on `srv-deepin-97` in the publisher-owned `tarobird/client-assets`
  directory, served on port 8790 by a small `http.server` wrapper that cron restarts
  at boot. The proxy mapping is what publishes that port to
  `https://8790.test.dxkj.online/`.

Release flow for the web layer:

1. `npm --prefix client run build`.
2. Pack with the **previous** published `manifest.json` as `--base` once a bundle is
   already active on the device; the archive then carries only changed files and
   applies on top of `versions/<baseVersion>`, which must still exist on the device
   (or match Electron's built-in `app.asar/dist` digest).
   A device with only the built-in assets has no base directory, so the first bundle
   after a fresh native install must be a full one (no `--base`) unless the bundled
   frontend digest matches the base manifest.
3. Upload `client-assets-<version>.zip`, `manifest.json`, `manifest.sig` and
   `latest.json` to the static directory, keeping the previous `manifest.json` as the
   next base.
4. If Android and desktop retain different bases, pack each platform against its own
   retained manifest, publish platform-suffixed archives and manifests
   (`manifest-android.json`, `manifest-desktop.json`, matching `.sig` files) and point
   each `latest.json` entry at its own archive/manifest/signature. Keep the desktop
   entry on `manifest.json` / `manifest.sig` when already-installed Electron shells
   must update too; newer shells also allow the suffixed manifest names. A device that
   rejects a manual check because it is already current now shows
   "Interface is up to date" in the settings panel instead of staying silent.

`versions/` keeps the active bundle plus two older ones, so the last two deltas stay
installable; a full bundle is required if the device has rolled back to its built-in
assets.

## Deliberate limits

- iOS is not covered. iOS needs its own startup hook and review of the App Store
  policy on downloaded code.
- Desktop asset bundles update only `client/dist`. The Electron main/preload code,
  native helpers and the bundled Host still require a full desktop App update.
- No staged rollout, no per-device pinning, no signature of the archive itself: the
  manifest signature plus the per-file hash check covers integrity.
- A bundle cannot change native behaviour. Anything that touches plugins, the
  WebView host, permissions or Host routes must ship in a full App package.

## Verification status

- `scripts/pack-client-assets.node-test.mjs` covers full/delta manifests, desktop
  version bounds and rejection of malformed bounds.
- `client/tests/client-assets.test.ts` covers Android and desktop feed selection,
  Android/desktop version gates, staging and activation state.
- `client/electron/tests/client-assets.test.mjs` covers signature and hash refusals,
  full and delta staging, built-in base bootstrap, activation/restart/rollback,
  command validation, single reload and public-key loading.
- Android: `:app:assembleDebug` with the pinned key succeeds (version code
  2026121301, `raw/client_assets_pubkey` present in the APK). Publishing, the LAN
  feed, the manifest signature and all 1043 file hashes were verified against the
  live channel; an on-device activation round-trip still needs a physical phone.
- Desktop: Electron store tests and the signed 1.9.7 delta apply were exercised
  against the actual 1.9.6 bundle digest; a physical Windows App activation is
  recorded in the delivery notes.
