import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildBundle, bundleDigest } from "../../../scripts/pack-client-assets.mjs";
import { DesktopClientAssets, loadClientAssetsPublicKey } from "../client-assets.mjs";
import { DesktopServices } from "../desktop-services.mjs";
import { validateViewRequest } from "../contract.mjs";

const parent = path.join(tmpdir(), "tarobot-desktop-client-assets.noindex");
await mkdir(parent, { recursive: true });

async function fixture(t, { appVersion = "1.9.0", builtin = {} } = {}) {
  const root = await mkdtemp(path.join(parent, "case-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dists = path.join(root, "dists");
  const builtinDir = path.join(root, "builtin");
  const versions = path.join(root, "versions");
  for (const [name, files] of Object.entries({ initial: { "index.html": "<html>v1</html>", "assets/app.js": "one", "assets/old.css": "old" }, ...builtin })) {
    for (const [file, body] of Object.entries(files)) {
      const target = path.join(dists, name, file);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, body);
    }
  }
  for (const [file, body] of Object.entries(builtin)) {
    const target = path.join(builtinDir, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, body);
  }
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const store = new DesktopClientAssets({ root: path.join(root, "client-assets"), builtinDir, publicKey: publicKey.export({ type: "spki", format: "pem" }), appVersion });
  await store.initialize();
  return { root, dists, builtinDir, store, privateKey, publicKey };
}

async function stage(store, built, name = "bundle.zip") {
  const written = await store.writeArchive(name, built.zip.toString("base64"));
  assert.equal(written.ok, true);
  return store.stage(written.path, built.manifestBytes.toString("utf8"), built.signature);
}

test("full bundle verifies, stages, activates, survives restart and rolls back", async t => {
  const f = await fixture(t);
  const built = buildBundle({ dist: path.join(f.dists, "initial"), version: "1.9.6", appId: "com.tarobot.client", key: f.privateKey, minAppVersion: "1.9.0" });
  assert.equal(f.store.status().activeVersion, "");
  assert.equal(f.store.root(), f.builtinDir);
  const staged = await stage(f.store, built);
  assert.equal(staged.ok, true, staged.error);
  assert.equal(staged.version, "1.9.6");
  const activated = await f.store.activate("1.9.6");
  assert.deepEqual(activated, { ok: true, version: "1.9.6" });
  assert.equal(f.store.status().activeVersion, "1.9.6");
  assert.equal(f.store.root(), path.join(f.root, "client-assets", "versions", "1.9.6"));
  assert.equal(await readFile(path.join(f.store.root(), "assets/app.js"), "utf8"), "one");

  const restarted = new DesktopClientAssets({ root: path.join(f.root, "client-assets"), builtinDir: f.builtinDir, publicKey: f.publicKey.export({ type: "spki", format: "pem" }), appVersion: "1.9.0" });
  await restarted.initialize();
  assert.equal(restarted.status().activeVersion, "1.9.6");
  assert.equal(restarted.root(), f.store.root());
  assert.deepEqual(await restarted.rollback(), { ok: true, version: "" });
  assert.equal(restarted.status().activeVersion, "");
  assert.equal(restarted.root(), f.builtinDir);
  assert.equal((await restarted.activate("9.9.9")).ok, false);
});

test("delta bundle applies on top of a stored base and removes old files", async t => {
  const f = await fixture(t);
  const first = buildBundle({ dist: path.join(f.dists, "initial"), version: "1.9.6", appId: "com.tarobot.client", key: f.privateKey });
  assert.equal((await stage(f.store, first)).ok, true);
  await writeFile(path.join(f.dists, "initial", "assets/app.js"), "two");
  await writeFile(path.join(f.dists, "initial", "assets/new.css"), "new");
  await rm(path.join(f.dists, "initial", "assets/old.css"));
  const second = buildBundle({ dist: path.join(f.dists, "initial"), version: "1.9.7", appId: "com.tarobot.client", key: f.privateKey, base: first.manifest });
  const staged = await stage(f.store, second, "delta.zip");
  assert.equal(staged.ok, true, staged.error);
  const target = path.join(f.root, "client-assets", "versions", "1.9.7");
  assert.equal(await readFile(path.join(target, "assets/app.js"), "utf8"), "two");
  assert.equal(await readFile(path.join(target, "assets/new.css"), "utf8"), "new");
  await assert.rejects(readFile(path.join(target, "assets/old.css")));
  assert.equal(bundleDigest(second.manifest.files), second.manifest.digest);
});

test("delta bundle can bootstrap from matching built-in desktop assets", async t => {
  const files = { "index.html": "<html>v1</html>", "assets/app.js": "one", "assets/old.css": "old" };
  const f = await fixture(t, { builtin: files });
  const first = buildBundle({ dist: path.join(f.dists, "initial"), version: "1.9.6", appId: "com.tarobot.client", key: f.privateKey });
  const builtinDigest = bundleDigest(await Promise.all(Object.entries(files).map(async ([name, body]) => ({
    path: name, size: Buffer.byteLength(body), sha256: createHash("sha256").update(body).digest("hex"),
  }))));
  assert.equal(builtinDigest, first.manifest.digest);
  await writeFile(path.join(f.dists, "initial", "assets/app.js"), "two");
  const second = buildBundle({ dist: path.join(f.dists, "initial"), version: "1.9.7", appId: "com.tarobot.client", key: f.privateKey, base: first.manifest });
  const staged = await stage(f.store, second, "delta-from-builtin.zip");
  assert.equal(staged.ok, true, staged.error);
  assert.equal(await readFile(path.join(f.root, "client-assets", "versions", "1.9.7", "assets/app.js"), "utf8"), "two");
});

test("tampered signatures, manifests and archives are refused without activation", async t => {
  const f = await fixture(t);
  const built = buildBundle({ dist: path.join(f.dists, "initial"), version: "1.9.6", appId: "com.tarobot.client", key: f.privateKey });
  const wrong = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const wrongKeyStore = new DesktopClientAssets({ root: path.join(f.root, "wrong"), builtinDir: f.builtinDir, publicKey: wrong.publicKey.export({ type: "spki", format: "pem" }), appVersion: "1.9.0" });
  await wrongKeyStore.initialize();
  const wrongArchive = await wrongKeyStore.writeArchive("bundle.zip", built.zip.toString("base64"));
  assert.deepEqual(await wrongKeyStore.stage(wrongArchive.path, built.manifestBytes.toString("utf8"), built.signature), { ok: false, error: "client_assets_invalid_signature" });

  const tamperedManifest = Buffer.from(built.manifestBytes.toString("utf8").replace('"1.9.6"', '"9.9.9"'));
  const archive = await f.store.writeArchive("bundle.zip", built.zip.toString("base64"));
  assert.deepEqual(await f.store.stage(archive.path, tamperedManifest.toString("utf8"), built.signature), { ok: false, error: "client_assets_invalid_signature" });

  const corrupt = Buffer.from(built.zip);
  corrupt[corrupt.length - 30] ^= 0xff;
  const corruptArchive = await f.store.writeArchive("corrupt.zip", corrupt.toString("base64"));
  const corruptResult = await f.store.stage(corruptArchive.path, built.manifestBytes.toString("utf8"), built.signature);
  assert.equal(corruptResult.ok, false);
  assert.equal(f.store.status().activeVersion, "");
  await assert.rejects(readFile(path.join(f.root, "client-assets", "versions", "1.9.6", "index.html")));
});

test("signed manifests reject unsafe paths, bad digests and unsupported app versions", async t => {
  const f = await fixture(t);
  const bytes = Buffer.from(JSON.stringify({ format: 1, appId: "com.tarobot.client", version: "1.9.7", digest: "0".repeat(64), removed: [], files: [{ path: "../escape.js", size: 1, sha256: "a".repeat(64) }] }));
  const signature = sign("sha256", bytes, f.privateKey).toString("base64");
  const archive = await f.store.writeArchive("fake.zip", Buffer.from("not a zip").toString("base64"));
  assert.deepEqual(await f.store.stage(archive.path, bytes.toString("utf8"), signature), { ok: false, error: "client_assets_invalid_manifest" });
  const built = buildBundle({ dist: path.join(f.dists, "initial"), version: "1.9.7", appId: "com.tarobot.client", key: f.privateKey, minAppVersion: "2.0.0" });
  assert.deepEqual(await stage(f.store, built), { ok: false, error: "client_assets_app_too_old" });
});

test("request commands validate input and keep controller authority", async t => {
  const f = await fixture(t);
  assert.equal(f.store.status().platform, "desktop");
  assert.equal((await f.store.request("client_assets_status", {})).configured, true);
  await assert.rejects(f.store.request("client_assets_status", { extra: true }), /invalid_client_assets_args/);
  await assert.rejects(f.store.request("client_assets_activate", { version: "../1.9.6" }), /invalid_client_assets_args/);
  assert.doesNotThrow(() => validateViewRequest({ command: "client_assets_status", args: {} }, { controller: true }));
  assert.throws(() => validateViewRequest({ command: "client_assets_status", args: {} }), /native_controller_required/);
  const window = new EventEmitter();
  let reloads = 0;
  Object.assign(window, { isDestroyed: () => false, webContents: { send() {}, reload: () => reloads++ } });
  const service = new DesktopServices(window, {}, { clientAssets: f.store });
  try {
    assert.equal((await service.request("client_assets_status", {}, () => true)).platform, "desktop");
    await assert.rejects(service.request("client_assets_status", {}, () => false), /native_document_retired/);
    await assert.rejects(service.request("client_assets_status", { extra: true }, () => true), /invalid_client_assets_args/);
    const built = buildBundle({ dist: path.join(f.dists, "initial"), version: "1.9.6", appId: "com.tarobot.client", key: f.privateKey });
    assert.equal((await stage(f.store, built)).ok, true);
    const activated = await service.request("client_assets_activate", { version: "1.9.6" }, () => true);
    assert.deepEqual(activated, { ok: true, version: "1.9.6" });
    await new Promise(resolve => setTimeout(resolve, 140));
    assert.equal(reloads, 1);
  } finally { service.dispose(); }
});

test("public key loading accepts only a public PEM and missing keys leave the feature off", async t => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const dir = await mkdtemp(path.join(parent, "key-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, "native"));
  await writeFile(path.join(dir, "native", "client-assets-pubkey.pem"), publicKey.export({ type: "spki", format: "pem" }));
  const loaded = loadClientAssetsPublicKey(undefined, dir);
  assert.equal(loaded.asymmetricKeyType, "rsa");
  const fromLoaded = new DesktopClientAssets({ root: path.join(dir, "state"), builtinDir: dir, publicKey: loaded, appVersion: "1.9.0" });
  await fromLoaded.initialize();
  assert.equal(fromLoaded.configured, true);
  await writeFile(path.join(dir, "native", "client-assets-pubkey.pem"), privateKey.export({ type: "pkcs8", format: "pem" }));
  assert.equal(loadClientAssetsPublicKey(undefined, dir), undefined);
  const store = new DesktopClientAssets({ root: path.join(dir, "state"), builtinDir: dir, publicKey: "", appVersion: "1.9.0" });
  await store.initialize();
  assert.equal(store.status().configured, false);
  assert.equal((await store.stage("x", "{}", "sig")).error, "client_assets_not_configured");
});
