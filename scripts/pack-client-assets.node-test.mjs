import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBundle, buildFeed, bundleDigest, listFiles } from "./pack-client-assets.mjs";

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), "client-assets-"));
  for (const [path, body] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, body);
  }
  return root;
}

function zipEntries(zip) {
  const names = [];
  let at = 0;
  while (at + 4 <= zip.length && zip.readUInt32LE(at) === 0x04034b50) {
    const compressed = zip.readUInt32LE(at + 18);
    const nameLength = zip.readUInt16LE(at + 26);
    const extra = zip.readUInt16LE(at + 28);
    names.push(zip.toString("utf8", at + 30, at + 30 + nameLength));
    at += 30 + nameLength + extra + compressed;
  }
  return names;
}

const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;

test("full bundle is signed over canonical manifest bytes and contains every file", () => {
  const dist = fixture({ "index.html": "<html></html>", "assets/app.js": "console.log(1)", "assets/app.css": "a{}" });
  const built = buildBundle({ dist, version: "1.9.0", appId: "com.tarobot.client", key });
  assert.equal(built.manifest.format, 1);
  assert.equal(built.manifest.files.length, 3);
  assert.equal(Object.hasOwn(built.manifest, "baseVersion"), false);
  assert.equal(Object.hasOwn(built.manifest, "baseDigest"), false);
  assert.deepEqual(zipEntries(built.zip).sort(), ["assets/app.css", "assets/app.js", "index.html"]);
  assert.equal(built.manifest.digest, bundleDigest(built.manifest.files));
});

test("signature verifies with the matching public key and breaks after tampering", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const dist = fixture({ "index.html": "<html></html>", "assets/app.js": "console.log(1)" });
  const built = buildBundle({ dist, version: "1.9.0", appId: "com.tarobot.client", key: privateKey });
  const signature = Buffer.from(built.signature, "base64");
  assert.equal(verify("sha256", built.manifestBytes, publicKey, signature), true);
  const tampered = Buffer.from(built.manifestBytes.toString("utf8").replace("1.9.0", "9.9.9"));
  assert.equal(verify("sha256", tampered, publicKey, signature), false);
});

test("delta bundle carries only changed files and records removals", () => {
  const dist = fixture({ "index.html": "<html>v1</html>", "assets/app.js": "one", "assets/old.css": "old" });
  const first = buildBundle({ dist, version: "1.9.0", appId: "com.tarobot.client", key });
  writeFileSync(join(dist, "assets", "app.js"), "two");
  writeFileSync(join(dist, "assets", "new.css"), "new");
  rmSync(join(dist, "assets", "old.css"));
  const second = buildBundle({ dist, version: "1.9.1", appId: "com.tarobot.client", key, base: first.manifest });
  assert.equal(second.manifest.baseVersion, "1.9.0");
  assert.equal(second.manifest.baseDigest, first.manifest.digest);
  assert.deepEqual(zipEntries(second.zip).sort(), ["assets/app.js", "assets/new.css"]);
  assert.deepEqual(second.manifest.removed, ["assets/old.css"]);
  assert.equal(second.manifest.files.length, 3);
});

test("rejects a dist without index.html", () => {
  const dist = fixture({ "assets/app.js": "console.log(1)" });
  assert.throws(() => buildBundle({ dist, version: "1.9.0", appId: "com.tarobot.client", key }), /dist_missing_index_html/);
});

test("desktop version bounds stay out of the Android feed entry", () => {
  const dist = fixture({ "index.html": "<html></html>" });
  const built = buildBundle({ dist, version: "1.9.9", appId: "com.tarobot.client", key, minAppVersion: "1.9.0", maxAppVersion: "2.0.0", minAppVersionCode: 2026121301 });
  assert.equal(built.manifest.minAppVersion, "1.9.0");
  assert.equal(built.manifest.maxAppVersion, "2.0.0");
  assert.throws(() => buildBundle({ dist, version: "1.9.7", appId: "com.tarobot.client", key, minAppVersion: "1.9" }), /stable semantic version/);
  const feed = buildFeed({ manifest: built.manifest, appId: "com.tarobot.client", appVersionCode: 2026122501, baseUrl: "https://example.test/client-assets", archiveName: "client-assets-1.9.9.zip" });
  assert.equal(Object.hasOwn(feed.android, "minAppVersion"), false);
  assert.equal(Object.hasOwn(feed.android, "maxAppVersion"), false);
  assert.equal(feed.android.appVersionCode, 2026122501);
  assert.equal(feed.desktop.minAppVersion, "1.9.0");
  assert.equal(feed.desktop.maxAppVersion, "2.0.0");
});

test("file listing hashes match sha256 of the bytes", () => {
  const dist = fixture({ "index.html": "", "assets/a.txt": "hello" });
  const files = listFiles(dist);
  const entry = files.find(f => f.path === "assets/a.txt");
  assert.equal(entry.sha256, sha256(Buffer.from("hello")));
  assert.equal(entry.size, 5);
});
