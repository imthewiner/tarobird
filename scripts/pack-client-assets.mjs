#!/usr/bin/env node
// Pack the built web client into a signed, optional-delta asset bundle that the
// Android shell can stage and serve instead of the assets inside the APK.
//
// Usage:
//   node scripts/pack-client-assets.mjs --dist client/dist --out release-assets \
//     --version 1.9.0 --app-version-code 2026120801 --key <private.pem> \
//     [--base <previous manifest.json>] [--base-url https://host/updates/client-assets]
//
// Outputs in --out:
//   <version>.zip        deterministic archive; with --base it carries only changed files
//   manifest.json        canonical JSON describing every file of the full bundle
//   manifest.sig         base64 RSA-SHA256 (PKCS#1 v1.5) signature of manifest.json bytes
//   latest.json          feed entry consumed by the client
//
// The manifest always describes the complete bundle. A delta archive is applied on
// top of the referenced base version by the device, then every file is re-hashed.
import { createHash, createPrivateKey, sign } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { readFileSync, readdirSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

export const FORMAT = 1;
const ZIP_DATE = 0x0021; // 1980-01-01, fixed so the archive is reproducible
const ZIP_TIME = 0x0000;

function sha256(bytes) { return createHash("sha256").update(bytes).digest("hex"); }

function stableVersion(version, label) {
  if (typeof version !== "string" || !/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(version)) {
    throw new Error(`${label} must be a stable semantic version`);
  }
  return version;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function bundleDigest(files) {
  const lines = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)).map(f => `${f.path}\n${f.sha256}\n${f.size}\n`);
  return sha256(lines.join(""));
}

export function listFiles(dist) {
  const out = [];
  const walk = dir => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const info = statSync(full);
      if (info.isDirectory()) walk(full);
      else if (info.isFile()) {
        const path = relative(dist, full).split(sep).join("/");
        const bytes = readFileSync(full);
        out.push({ path, size: bytes.length, sha256: sha256(bytes), bytes });
      }
    }
  };
  walk(dist);
  return out;
}

// Minimal deterministic zip writer: deflate + fixed timestamp, sorted entries.
export function writeZip(entries) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.path, "utf8");
    const body = deflateRawSync(entry.bytes, { level: 9 });
    const crc = crc32(entry.bytes);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8); local.writeUInt16LE(ZIP_TIME, 10); local.writeUInt16LE(ZIP_DATE, 12);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(entry.bytes.length, 22);
    local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
    locals.push(local, name, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8); central.writeUInt16LE(8, 10); central.writeUInt16LE(ZIP_TIME, 12);
    central.writeUInt16LE(ZIP_DATE, 14); central.writeUInt32LE(crc, 16); central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(entry.bytes.length, 24); central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const centralBytes = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBytes.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBytes, end]);
}

let crcTable;
function crc32(bytes) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcTable[i] = c >>> 0; }
  }
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export function buildBundle(options) {
  const files = listFiles(options.dist);
  if (!files.length) throw new Error("dist_empty");
  if (!files.some(f => f.path === "index.html")) throw new Error("dist_missing_index_html");
  const base = options.base ?? null;
  const changed = base ? files.filter(f => !base.files.some(b => b.path === f.path && b.sha256 === f.sha256)) : files;
  const removed = base ? base.files.filter(b => !files.some(f => f.path === b.path)).map(b => b.path) : [];
  const manifest = {
    format: FORMAT,
    appId: options.appId,
    version: options.version,
    digest: bundleDigest(files),
    // Full bundles omit these keys: Android's org.json optString() turns a JSON
    // null into the literal string "null", which looks like a delta base.
    ...(base ? { baseVersion: base.version, baseDigest: base.digest } : {}),
    removed,
    files: files.map(({ path, size, sha256: hash }) => ({ path, size, sha256: hash })),
  };
  if (options.minAppVersionCode) manifest.minAppVersionCode = options.minAppVersionCode;
  if (options.maxAppVersionCode) manifest.maxAppVersionCode = options.maxAppVersionCode;
  if (options.minAppVersion) manifest.minAppVersion = stableVersion(options.minAppVersion, "minAppVersion");
  if (options.maxAppVersion) manifest.maxAppVersion = stableVersion(options.maxAppVersion, "maxAppVersion");
  const manifestBytes = Buffer.from(canonicalJson(manifest), "utf8");
  const privateKey = typeof options.key === "string" || Buffer.isBuffer(options.key) ? createPrivateKey(options.key) : options.key;
  const signature = sign("sha256", manifestBytes, privateKey).toString("base64");
  const zip = writeZip(changed);
  return { manifest, manifestBytes, signature, zip, changed, removed, files };
}

export function buildFeed({ manifest, appId, appVersionCode, baseUrl, archiveName, notes = "" }) {
  const common = {
    version: manifest.version,
    archive: `${baseUrl}/${archiveName}`, manifest: `${baseUrl}/manifest.json`, signature: `${baseUrl}/manifest.sig`,
    digest: manifest.digest, baseVersion: manifest.baseVersion ?? null, notes,
  };
  // Semantic App-version bounds apply only to the Electron desktop shell. Keep
  // them out of the Android feed entry: older Android shells lack appVersion
  // and rejected any entry carrying minAppVersion as client_assets_invalid_feed.
  const desktopBounds = {
    ...(manifest.minAppVersion ? { minAppVersion: manifest.minAppVersion } : {}),
    ...(manifest.maxAppVersion ? { maxAppVersion: manifest.maxAppVersion } : {}),
  };
  return {
    format: FORMAT, appId,
    android: { ...common, appVersionCode },
    // The same complete/delta web bundle can be applied by the Electron shell.
    desktop: { ...common, ...desktopBounds },
  };
}

function arg(argv, name, fallback) {
  const at = argv.indexOf(`--${name}`);
  return at >= 0 && argv[at + 1] ? argv[at + 1] : fallback;
}

function main() {
  const argv = process.argv.slice(2);
  const dist = resolve(arg(argv, "dist", "client/dist"));
  const out = resolve(arg(argv, "out", "release-assets"));
  const version = arg(argv, "version");
  const appId = arg(argv, "app-id", "com.tarobot.client");
  const appVersionCode = Number(arg(argv, "app-version-code", "0"));
  const keyPath = arg(argv, "key");
  if (!version || !keyPath) throw new Error("usage: --version and --key are required");
  const basePath = arg(argv, "base");
  const base = basePath && statSync(basePath).isFile() ? JSON.parse(readFileSync(basePath, "utf8")) : null;
  const built = buildBundle({
    dist, version, appId, key: readFileSync(keyPath), base,
    minAppVersionCode: Number(arg(argv, "min-app-version-code", String(appVersionCode || 0))) || undefined,
    maxAppVersionCode: arg(argv, "max-app-version-code") ? Number(arg(argv, "max-app-version-code")) : undefined,
    minAppVersion: arg(argv, "min-app-version"),
    maxAppVersion: arg(argv, "max-app-version"),
  });
  mkdirSync(out, { recursive: true });
  const archiveName = `client-assets-${version}.zip`;
  writeFileSync(join(out, archiveName), built.zip);
  writeFileSync(join(out, "manifest.json"), built.manifestBytes);
  writeFileSync(join(out, "manifest.sig"), built.signature);
  const baseUrl = arg(argv, "base-url", "");
  const feed = buildFeed({ manifest: built.manifest, appId, appVersionCode, baseUrl, archiveName, notes: arg(argv, "notes", "") });
  writeFileSync(join(out, "latest.json"), `${JSON.stringify(feed, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({
    version, files: built.files.length, uploaded: built.changed.length, removed: built.removed.length,
    archiveBytes: built.zip.length, digest: built.manifest.digest,
  })}\n`);
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}` || process.argv[1]?.endsWith("pack-client-assets.mjs")) main();
