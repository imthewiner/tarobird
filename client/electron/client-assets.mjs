// Signed web-asset bundles for the Electron desktop shell.
//
// The web layer downloads the feed and archive; this main-process store owns
// signature verification, per-file hashes, staging, activation and rollback.
// The public key is pinned outside app.asar in resources/native and never comes
// from the renderer. A valid bundle only replaces the web assets; native code
// and the bundled Host still ship in the full desktop update.
import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { inflateRawSync } from "node:zlib";

export const CLIENT_ASSETS_APP_ID = "com.tarobot.client";
export const CLIENT_ASSETS_FORMAT = 1;
export const CLIENT_ASSETS_COMMANDS = Object.freeze([
  "client_assets_status",
  "client_assets_write_archive",
  "client_assets_stage",
  "client_assets_activate",
  "client_assets_rollback",
]);
export const CLIENT_ASSETS_MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
export const CLIENT_ASSETS_MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
export const CLIENT_ASSETS_MAX_FILE_BYTES = 64 * 1024 * 1024;
export const CLIENT_ASSETS_MAX_BUNDLE_BYTES = 256 * 1024 * 1024;
export const CLIENT_ASSETS_MAX_ENTRIES = 8_000;

const SAFE_VERSION = /^[A-Za-z0-9._-]{1,128}$/;
const SAFE_FILE = /^[A-Za-z0-9._/-]{1,512}$/;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SHA256 = /^[a-f0-9]{64}$/i;

class ClientAssetError extends Error {
  constructor(code) { super(code); this.name = "ClientAssetError"; }
}
const fail = code => { throw new ClientAssetError(code); };

export function sha256(bytes) { return createHash("sha256").update(bytes).digest("hex"); }

export function bundleDigest(files) {
  const lines = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map(file => `${file.path}\n${file.sha256}\n${file.size}\n`).join("");
  return sha256(lines);
}

function safePath(value) {
  return typeof value === "string" && SAFE_FILE.test(value) && !value.startsWith("/") && !value.includes("..") && !value.endsWith("/");
}

function optionalText(value) {
  if (value === null || value === undefined) return "";
  const text = String(value).trim();
  return text === "null" ? "" : text;
}

function semverParts(version) {
  const match = SEMVER.exec(version);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

function compareVersions(a, b) {
  for (let at = 0; at < 3; at++) if (a[at] !== b[at]) return a[at] < b[at] ? -1 : 1;
  return 0;
}

function checkAppVersion(manifest, appVersion) {
  const min = optionalText(manifest.minAppVersion);
  const max = optionalText(manifest.maxAppVersion);
  if (!min && !max) return;
  const installed = semverParts(appVersion);
  const minParts = min ? semverParts(min) : undefined;
  const maxParts = max ? semverParts(max) : undefined;
  if (!installed || min && !minParts || max && !maxParts) fail("client_assets_invalid_manifest");
  if (minParts && compareVersions(installed, minParts) < 0) fail("client_assets_app_too_old");
  if (maxParts && compareVersions(installed, maxParts) > 0) fail("client_assets_app_too_new");
}

function readManifestFiles(manifest) {
  if (!Array.isArray(manifest.files) || manifest.files.length < 1 || manifest.files.length > CLIENT_ASSETS_MAX_ENTRIES) {
    fail("client_assets_invalid_manifest");
  }
  const files = [], seen = new Set();
  let total = 0;
  for (const item of manifest.files) {
    if (!item || typeof item !== "object" || Array.isArray(item)) fail("client_assets_invalid_manifest");
    const filePath = item.path;
    if (!safePath(filePath) || seen.has(filePath)) fail("client_assets_invalid_manifest");
    if (!Number.isSafeInteger(item.size) || item.size < 0 || item.size > CLIENT_ASSETS_MAX_FILE_BYTES) fail("client_assets_invalid_manifest");
    if (typeof item.sha256 !== "string" || !SHA256.test(item.sha256)) fail("client_assets_invalid_manifest");
    seen.add(filePath);
    total += item.size;
    if (total > CLIENT_ASSETS_MAX_BUNDLE_BYTES) fail("client_assets_too_large");
    files.push({ path: filePath, size: item.size, sha256: item.sha256.toLowerCase() });
  }
  return files;
}

export function validateManifest(manifest, appVersion) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) fail("client_assets_invalid_manifest");
  if (manifest.format !== CLIENT_ASSETS_FORMAT) fail("client_assets_unsupported_format");
  if ((manifest.appId ?? CLIENT_ASSETS_APP_ID) !== CLIENT_ASSETS_APP_ID) fail("client_assets_wrong_app");
  if (typeof manifest.version !== "string" || !SAFE_VERSION.test(manifest.version)) fail("client_assets_invalid_version");
  const baseVersion = optionalText(manifest.baseVersion);
  const baseDigest = optionalText(manifest.baseDigest);
  if (baseVersion && !SAFE_VERSION.test(baseVersion)) fail("client_assets_invalid_manifest");
  if (baseVersion && !SHA256.test(baseDigest)) fail("client_assets_invalid_manifest");
  if (!baseVersion && baseDigest) fail("client_assets_invalid_manifest");
  if (typeof manifest.digest !== "string" || !SHA256.test(manifest.digest)) fail("client_assets_invalid_manifest");
  const files = readManifestFiles(manifest);
  if (bundleDigest(files) !== manifest.digest.toLowerCase()) fail("client_assets_digest_mismatch");
  if (!files.some(file => file.path === "index.html")) fail("client_assets_invalid_manifest");
  if (manifest.removed !== undefined) {
    if (!Array.isArray(manifest.removed) || manifest.removed.length > CLIENT_ASSETS_MAX_ENTRIES
      || manifest.removed.some(item => !safePath(item))) fail("client_assets_invalid_manifest");
  }
  checkAppVersion(manifest, appVersion);
  return { ...manifest, baseVersion, baseDigest: baseDigest.toLowerCase(), digest: manifest.digest.toLowerCase(), files };
}

export function verifyManifestSignature(manifestBytes, signature, key) {
  if (!key) return false;
  if (typeof signature !== "string" || !signature.trim()) return false;
  try {
    const bytes = Buffer.from(signature.trim(), "base64");
    return verify("sha256", manifestBytes, key, bytes);
  } catch {
    return false;
  }
}

export function parsePublicKey(value) {
  if (!value) return undefined;
  if (typeof value === "object" && value.type === "public" && typeof value.asymmetricKeyType === "string") return value;
  try {
    const text = Buffer.isBuffer(value) ? value.toString("utf8") : String(value);
    if (!text.includes("-----BEGIN PUBLIC KEY-----") || text.includes("PRIVATE KEY")) return undefined;
    return createPublicKey(text);
  } catch {
    return undefined;
  }
}

export async function digestDirectory(root, { includeManifest = false } = {}) {
  const files = [];
  const walk = async (dir, prefix) => {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) fail("client_assets_unsafe_path");
      if (entry.isDirectory()) { await walk(full, relative); continue; }
      if (!entry.isFile()) fail("client_assets_unsafe_path");
      if (!includeManifest && relative === "manifest.json") continue;
      if (!safePath(relative)) fail("client_assets_unsafe_path");
      const bytes = await readFile(full);
      files.push({ path: relative, size: bytes.length, sha256: sha256(bytes) });
    }
  };
  await walk(root, "");
  return { files, digest: bundleDigest(files) };
}

async function matchesDirectory(root, expectedFiles) {
  try {
    for (const expected of expectedFiles) {
      const file = path.join(root, ...expected.path.split("/"));
      const info = await lstat(file);
      if (!info.isFile() || info.isSymbolicLink() || info.size !== expected.size) return false;
      const hash = sha256(await readFile(file));
      if (hash !== expected.sha256) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function copyTree(from, to, prefix = "") {
  const entries = await readdir(from, { withFileTypes: true });
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isSymbolicLink()) fail("client_assets_unsafe_path");
    if (entry.isDirectory()) {
      await mkdir(target, { recursive: true });
      await copyTree(source, target, relative);
    } else if (entry.isFile()) {
      if (!safePath(relative)) fail("client_assets_unsafe_path");
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, await readFile(source));
    } else {
      fail("client_assets_unsafe_path");
    }
  }
}

async function pruneUnknown(dir, root, expected) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await pruneUnknown(full, root, expected);
      if ((await readdir(full)).length === 0) await rm(full, { recursive: true, force: true });
    } else {
      const relative = path.relative(root, full).split(path.sep).join("/");
      if (!expected.has(relative)) await rm(full, { force: true });
    }
  }
}

async function extractArchive(archive, target) {
  const bytes = archive;
  if (!Buffer.isBuffer(bytes) || bytes.length < 22 || bytes.length > CLIENT_ASSETS_MAX_ARCHIVE_BYTES) fail("client_assets_invalid_archive");
  let end = -1;
  const minimum = Math.max(0, bytes.length - 0xffff - 22);
  for (let at = bytes.length - 22; at >= minimum; at--) {
    if (bytes.readUInt32LE(at) === 0x06054b50) {
      const disk = bytes.readUInt16LE(at + 4), directoryDisk = bytes.readUInt16LE(at + 6);
      const diskCount = bytes.readUInt16LE(at + 8), count = bytes.readUInt16LE(at + 10);
      const size = bytes.readUInt32LE(at + 12), offset = bytes.readUInt32LE(at + 16);
      if (disk !== 0 || directoryDisk !== 0 || diskCount !== count || count === 0xffff || size === 0xffffffff || offset === 0xffffffff) continue;
      if (offset + size > at || at + 22 > bytes.length) continue;
      end = at;
      if (count > CLIENT_ASSETS_MAX_ENTRIES) fail("client_assets_too_many_entries");
      const seen = new Set();
      let cursor = offset, total = 0, entries = 0;
      for (let index = 0; index < count; index++) {
        if (cursor + 46 > offset + size || bytes.readUInt32LE(cursor) !== 0x02014b50) fail("client_assets_invalid_archive");
        const flags = bytes.readUInt16LE(cursor + 8), method = bytes.readUInt16LE(cursor + 10);
        const compressed = bytes.readUInt32LE(cursor + 20), uncompressed = bytes.readUInt32LE(cursor + 24);
        const nameLength = bytes.readUInt16LE(cursor + 28), extraLength = bytes.readUInt16LE(cursor + 30), commentLength = bytes.readUInt16LE(cursor + 32);
        const diskStart = bytes.readUInt16LE(cursor + 34), localOffset = bytes.readUInt32LE(cursor + 42);
        const next = cursor + 46 + nameLength + extraLength + commentLength;
        if (next > offset + size) fail("client_assets_invalid_archive");
        if (flags & 1 || diskStart !== 0 || ![0, 8].includes(method)) fail("client_assets_invalid_archive");
        const name = bytes.subarray(cursor + 46, cursor + 46 + nameLength).toString("utf8");
        if (!safePath(name) || seen.has(name)) fail("client_assets_unsafe_path");
        if (compressed > CLIENT_ASSETS_MAX_ARCHIVE_BYTES || uncompressed > CLIENT_ASSETS_MAX_FILE_BYTES) fail("client_assets_too_large");
        if (localOffset + 30 > offset || bytes.readUInt32LE(localOffset) !== 0x04034b50) fail("client_assets_invalid_archive");
        if (bytes.readUInt16LE(localOffset + 8) !== method) fail("client_assets_invalid_archive");
        const localName = bytes.readUInt16LE(localOffset + 26), localExtra = bytes.readUInt16LE(localOffset + 28);
        const dataStart = localOffset + 30 + localName + localExtra;
        if (dataStart + compressed > offset) fail("client_assets_invalid_archive");
        const compressedBytes = bytes.subarray(dataStart, dataStart + compressed);
        let content;
        if (method === 0) {
          if (compressed !== uncompressed) fail("client_assets_invalid_archive");
          content = Buffer.from(compressedBytes);
        } else {
          try { content = inflateRawSync(compressedBytes, { maxOutputLength: CLIENT_ASSETS_MAX_FILE_BYTES }); }
          catch { fail("client_assets_too_large"); }
        }
        if (content.length !== uncompressed) fail("client_assets_invalid_archive");
        entries++; total += content.length;
        if (entries > CLIENT_ASSETS_MAX_ENTRIES || total > CLIENT_ASSETS_MAX_BUNDLE_BYTES) fail("client_assets_too_large");
        await mkdir(path.dirname(path.join(target, ...name.split("/"))), { recursive: true });
        await writeFile(path.join(target, ...name.split("/")), content);
        seen.add(name);
        cursor = next;
      }
      return;
    }
  }
  fail("client_assets_invalid_archive");
}

export class DesktopClientAssets {
  constructor({ root, builtinDir, publicKey, appVersion }) {
    if (typeof root !== "string" || !path.isAbsolute(root) || typeof builtinDir !== "string" || !path.isAbsolute(builtinDir)
      || typeof appVersion !== "string" || !SEMVER.test(appVersion)) throw new Error("invalid_client_assets_configuration");
    this.rootDir = root;
    this.builtinDir = builtinDir;
    this.appVersion = appVersion;
    this.key = parsePublicKey(publicKey);
    this.active = undefined;
  }

  get configured() { return Boolean(this.key); }
  get versionsDir() { return path.join(this.rootDir, "versions"); }
  get downloadsDir() { return path.join(this.rootDir, "downloads"); }
  get activeFile() { return path.join(this.rootDir, "active.json"); }

  versionDir(version) {
    if (typeof version !== "string" || !SAFE_VERSION.test(version)) fail("client_assets_invalid_version");
    return path.join(this.versionsDir, version);
  }

  async initialize() {
    this.active = undefined;
    if (!this.configured) return;
    try {
      const state = JSON.parse(await readFile(this.activeFile, "utf8"));
      const version = state?.version;
      const dir = this.versionDir(version);
      if (!await this.verifyInstalled(version)) throw new ClientAssetError("client_assets_inactive");
      this.active = { version, dir, activatedAt: Number.isSafeInteger(state.activatedAt) ? state.activatedAt : 0 };
    } catch {
      await rm(this.activeFile, { force: true }).catch(() => undefined);
      this.active = undefined;
    }
  }

  root() { return this.active?.dir ?? this.builtinDir; }

  async readInstalledManifest(version) {
    const dir = this.versionDir(version);
    const manifestJson = await readFile(path.join(dir, "manifest.json"), "utf8").catch(() => fail("client_assets_missing_bundle"));
    let parsed;
    try { parsed = JSON.parse(manifestJson); } catch { fail("client_assets_invalid_manifest"); }
    const manifest = validateManifest(parsed, this.appVersion);
    if (manifest.version !== version) fail("client_assets_invalid_manifest");
    if (!await matchesDirectory(dir, manifest.files)) fail("client_assets_file_mismatch");
    return { dir, manifest };
  }

  async verifyInstalled(version) {
    try { await this.readInstalledManifest(version); return true; } catch { return false; }
  }

  status() {
    return {
      configured: this.configured,
      platform: "desktop",
      appVersionCode: 0,
      appVersion: this.appVersion,
      activeVersion: this.active?.version ?? "",
      activeAt: this.active?.activatedAt ?? 0,
      serverBasePath: this.active?.dir ?? "builtin",
    };
  }

  async writeArchive(name, data) {
    if (!this.configured) return { ok: false, error: "client_assets_not_configured" };
    if (typeof name !== "string" || typeof data !== "string" || !name || name.length > 200 || !data || data.length > Math.ceil(CLIENT_ASSETS_MAX_ARCHIVE_BYTES / 3) * 4 + 4) {
      return { ok: false, error: "client_assets_invalid_archive" };
    }
    if (data.length % 4 !== 0) return { ok: false, error: "client_assets_invalid_archive" };
    const bytes = Buffer.from(data, "base64");
    if (bytes.toString("base64") !== data) return { ok: false, error: "client_assets_invalid_archive" };
    if (!bytes.length || bytes.length > CLIENT_ASSETS_MAX_ARCHIVE_BYTES) return { ok: false, error: "client_assets_too_large" };
    const safe = name.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_");
    if (!safe) return { ok: false, error: "client_assets_invalid_archive" };
    await mkdir(this.downloadsDir, { recursive: true, mode: 0o700 });
    const target = path.join(this.downloadsDir, safe);
    const temporary = path.join(this.downloadsDir, `.${safe}.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
      await rm(target, { force: true });
      await rename(temporary, target);
      return { ok: true, path: target };
    } catch {
      await rm(temporary, { force: true }).catch(() => undefined);
      return { ok: false, error: "client_assets_write_failed" };
    }
  }

  async resolveBase(manifest) {
    if (!manifest.baseVersion) return undefined;
    const expected = manifest.baseDigest;
    const candidates = [];
    const installed = path.join(this.versionsDir, manifest.baseVersion);
    try {
      const baseManifest = validateManifest(JSON.parse(await readFile(path.join(installed, "manifest.json"), "utf8")), this.appVersion);
      if (baseManifest.version === manifest.baseVersion && baseManifest.digest === expected) candidates.push(installed);
    } catch { /* try the bundled assets as base */ }
    try {
      const builtin = await digestDirectory(this.builtinDir);
      if (builtin.digest === expected) candidates.push(this.builtinDir);
    } catch { /* no usable bundled base */ }
    for (const candidate of candidates) {
      try {
        const files = (await digestDirectory(candidate)).files.filter(file => file.path !== "manifest.json");
        if (bundleDigest(files) === expected) return candidate;
      } catch { /* try next */ }
    }
    fail("client_assets_missing_base");
  }

  async pruneVersions(keep) {
    const entries = await readdir(this.versionsDir, { withFileTypes: true }).catch(() => []);
    const dirs = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const full = path.join(this.versionsDir, entry.name);
      dirs.push({ name: entry.name, full, mtime: (await stat(full)).mtimeMs });
    }
    dirs.sort((a, b) => b.mtime - a.mtime);
    let kept = 0;
    for (const dir of dirs) {
      if (dir.name === keep) continue;
      if (++kept > 2) await rm(dir.full, { recursive: true, force: true });
    }
  }

  async stage(archivePath, manifestJson, signature) {
    if (!this.configured) return { ok: false, error: "client_assets_not_configured" };
    if (typeof archivePath !== "string" || typeof manifestJson !== "string" || typeof signature !== "string"
      || manifestJson.length > CLIENT_ASSETS_MAX_MANIFEST_BYTES || signature.length > 4096) {
      return { ok: false, error: "client_assets_invalid_manifest" };
    }
    const archive = path.resolve(archivePath);
    const relative = path.relative(this.downloadsDir, archive);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return { ok: false, error: "client_assets_missing_archive" };
    try {
      const info = await lstat(archive);
      if (!info.isFile() || info.isSymbolicLink() || info.size > CLIENT_ASSETS_MAX_ARCHIVE_BYTES) {
        return { ok: false, error: "client_assets_missing_archive" };
      }
      const manifestBytes = Buffer.from(manifestJson, "utf8");
      if (!verifyManifestSignature(manifestBytes, signature, this.key)) return { ok: false, error: "client_assets_invalid_signature" };
      let parsed;
      try { parsed = JSON.parse(manifestJson); } catch { fail("client_assets_invalid_manifest"); }
      const manifest = validateManifest(parsed, this.appVersion);
      const target = this.versionDir(manifest.version);
      if (await matchesDirectory(target, manifest.files).catch(() => false)) {
        const installed = await this.readInstalledManifest(manifest.version).catch(() => undefined);
        if (installed?.manifest.digest === manifest.digest) return { ok: true, version: manifest.version, path: target };
      }
      const base = await this.resolveBase(manifest);
      await mkdir(this.versionsDir, { recursive: true, mode: 0o700 });
      const staging = path.join(this.versionsDir, `.staging-${manifest.version}-${randomUUID()}`);
      await mkdir(staging, { recursive: true, mode: 0o700 });
      try {
        if (base) await copyTree(base, staging);
        await extractArchive(await readFile(archive), staging);
        if (Array.isArray(manifest.removed)) {
          for (const removed of manifest.removed) await rm(path.join(staging, ...removed.split("/")), { recursive: true, force: true });
        }
        const expected = new Set(manifest.files.map(file => file.path));
        await pruneUnknown(staging, staging, expected);
        for (const file of manifest.files) {
          const installed = path.join(staging, ...file.path.split("/"));
          const info = await lstat(installed).catch(() => undefined);
          if (!info?.isFile() || info.isSymbolicLink() || info.size !== file.size || sha256(await readFile(installed)) !== file.sha256) {
            fail(`client_assets_file_mismatch:${file.path}`);
          }
        }
        const actual = await digestDirectory(staging, { includeManifest: true });
        if (actual.files.length !== manifest.files.length || actual.digest !== manifest.digest) fail("client_assets_digest_mismatch");
        await writeFile(path.join(staging, "manifest.json"), manifestBytes, { mode: 0o600 });
        await rm(target, { recursive: true, force: true });
        await rename(staging, target);
        await this.pruneVersions(manifest.version);
        return { ok: true, version: manifest.version, path: target };
      } finally {
        await rm(staging, { recursive: true, force: true }).catch(() => undefined);
      }
    } catch (error) {
      return { ok: false, error: error instanceof ClientAssetError ? error.message : "client_assets_stage_failed" };
    }
  }

  async activate(version) {
    if (!this.configured) return { ok: false, error: "client_assets_not_configured" };
    try {
      const { dir } = await this.readInstalledManifest(version);
      const activatedAt = Date.now();
      const state = { version, path: dir, activatedAt };
      await mkdir(this.rootDir, { recursive: true, mode: 0o700 });
      const temporary = path.join(this.rootDir, `.active.${randomUUID()}.tmp`);
      await writeFile(temporary, JSON.stringify(state), { mode: 0o600, flag: "wx" });
      await rm(this.activeFile, { force: true });
      await rename(temporary, this.activeFile);
      this.active = { version, dir, activatedAt };
      return { ok: true, version };
    } catch (error) {
      return { ok: false, error: error instanceof ClientAssetError ? error.message : "client_assets_activate_failed" };
    }
  }

  async rollback() {
    await rm(this.activeFile, { force: true });
    this.active = undefined;
    return { ok: true, version: "" };
  }

  async request(command, input, active = () => true) {
    if (!active()) throw new Error("native_document_retired");
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null) {
      throw new Error("invalid_client_assets_args");
    }
    const keys = Object.keys(input).sort();
    const exact = expected => keys.length === expected.length && expected.every((key, index) => keys[index] === key);
    if (command === "client_assets_status") {
      if (!exact([])) throw new Error("invalid_client_assets_args");
      return this.status();
    }
    if (command === "client_assets_write_archive") {
      if (!exact(["data", "name"]) || typeof input.name !== "string" || typeof input.data !== "string") throw new Error("invalid_client_assets_args");
      return this.writeArchive(input.name, input.data);
    }
    if (command === "client_assets_stage") {
      if (!exact(["archive", "manifest", "signature"]) || typeof input.archive !== "string" || typeof input.manifest !== "string" || typeof input.signature !== "string") {
        throw new Error("invalid_client_assets_args");
      }
      return this.stage(input.archive, input.manifest, input.signature);
    }
    if (command === "client_assets_activate") {
      if (!exact(["version"]) || typeof input.version !== "string" || !SAFE_VERSION.test(input.version)) throw new Error("invalid_client_assets_args");
      return this.activate(input.version);
    }
    if (command === "client_assets_rollback") {
      if (!exact([])) throw new Error("invalid_client_assets_args");
      return this.rollback();
    }
    throw new Error("unknown_client_assets_command");
  }
}

export const clientAssetsPublicKeyPath = (resourcesDir) => path.join(resourcesDir, 'native', 'client-assets-pubkey.pem');

export function loadClientAssetsPublicKey(readFileImpl = readFileSync, resourcesDir) {
  try { return parsePublicKey(readFileImpl(clientAssetsPublicKeyPath(resourcesDir), "utf8")); }
  catch { return undefined; }
}
