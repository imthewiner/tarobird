// Signed web-asset bundles for the Capacitor shells and the Electron desktop
// shell.
//
// The JavaScript layer only fetches and moves bytes. The archive signature, the
// per-file hashes and the App version gate are verified natively against the key
// pinned in the App (see android/.../ClientAssetStore.java and
// electron/client-assets.mjs), so nothing here can install a bundle on its own.
export const CLIENT_ASSETS_APP_ID = "com.tarobot.client";
export const CLIENT_ASSETS_FORMAT = 1;

export type ClientAssetsPlatform = "android" | "desktop";

export type ClientAssetsError =
  | "client_assets_unsupported_format"
  | "client_assets_wrong_app"
  | "client_assets_app_too_old"
  | "client_assets_app_too_new"
  | "client_assets_digest_mismatch"
  | "client_assets_download_failed"
  | "client_assets_archive_mismatch";

export interface ClientAssetsFeedEntry {
  version: string;
  appVersionCode?: number;
  archive: string;
  manifest: string;
  signature: string;
  digest: string;
  baseVersion?: string | null;
  notes?: string;
  minAppVersionCode?: number;
  maxAppVersionCode?: number;
  minAppVersion?: string;
  maxAppVersion?: string;
}

export interface ClientAssetsFeed {
  format: number;
  appId: string;
  android?: ClientAssetsFeedEntry;
  desktop?: ClientAssetsFeedEntry;
}

export interface ClientAssetsState {
  configured: boolean;
  appVersionCode: number;
  platform?: ClientAssetsPlatform;
  appVersion?: string;
  activeVersion: string;
  activeAt: number;
  serverBasePath: string;
}

export interface StagedBundle {
  ok: boolean;
  error?: string;
  version?: string;
  path?: string;
}

/** Result of reading the feed: either a usable entry or the reason it was refused. */
export type Candidate =
  | { ok: true; entry: ClientAssetsFeedEntry }
  | { ok: false; reason: "up_to_date" | ClientAssetsError };

export function parseFeed(raw: unknown): ClientAssetsFeed {
  if (!raw || typeof raw !== "object") throw new Error("client_assets_invalid_feed");
  const feed = raw as ClientAssetsFeed;
  if (feed.format !== CLIENT_ASSETS_FORMAT) throw new Error("client_assets_unsupported_format");
  if (feed.appId !== CLIENT_ASSETS_APP_ID) throw new Error("client_assets_wrong_app");
  return feed;
}

function semverParts(version: string): [number, number, number] | undefined {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareVersions(a: [number, number, number], b: [number, number, number]): number {
  for (let at = 0; at < 3; at++) {
    if (a[at] !== b[at]) return a[at] < b[at] ? -1 : 1;
  }
  return 0;
}

/**
 * Picks the entry for the current platform when it is newer than what is
 * already active and the installed App is inside the bundle's supported range.
 */
export function selectCandidate(feed: ClientAssetsFeed, state: ClientAssetsState): Candidate {
  const platform = state.platform ?? "android";
  const entry = platform === "desktop" ? feed.desktop ?? feed.android : feed.android;
  if (!entry || !entry.version || !entry.archive || !entry.manifest || !entry.signature || !entry.digest) {
    throw new Error("client_assets_invalid_feed");
  }
  if (entry.version === state.activeVersion) return { ok: false, reason: "up_to_date" };
  if (platform === "android") {
    if (entry.minAppVersionCode !== undefined && state.appVersionCode < entry.minAppVersionCode) {
      return { ok: false, reason: "client_assets_app_too_old" };
    }
    if (entry.maxAppVersionCode !== undefined && state.appVersionCode > entry.maxAppVersionCode) {
      return { ok: false, reason: "client_assets_app_too_new" };
    }
  }
  // Semantic App-version bounds belong to the Electron desktop shell. Android
  // gates against its numeric APK version code above and must ignore these
  // desktop-only fields; older Android shells also do not report appVersion.
  if (platform === "desktop" && (entry.minAppVersion !== undefined || entry.maxAppVersion !== undefined)) {
    const installed = state.appVersion && semverParts(state.appVersion);
    const min = entry.minAppVersion === undefined ? undefined : semverParts(entry.minAppVersion);
    const max = entry.maxAppVersion === undefined ? undefined : semverParts(entry.maxAppVersion);
    if (!installed || entry.minAppVersion !== undefined && !min || entry.maxAppVersion !== undefined && !max) {
      throw new Error("client_assets_invalid_feed");
    }
    if (min && compareVersions(installed, min) < 0) return { ok: false, reason: "client_assets_app_too_old" };
    if (max && compareVersions(installed, max) > 0) return { ok: false, reason: "client_assets_app_too_new" };
  }
  return { ok: true, entry };
}

/** Content-addressed archive name so a retry never reuses a half-written file. */
export function archiveName(entry: ClientAssetsFeedEntry): string {
  const safe = entry.digest.replace(/[^a-f0-9]/gi, "").slice(0, 16) || "bundle";
  return `client-assets-${entry.version.replace(/[^0-9A-Za-z._-]/g, "_")}-${safe}.zip`;
}

export interface ClientAssetsDependencies {
  feedUrl: string;
  native: {
    status(): Promise<ClientAssetsState>;
    writeArchive(options: { name: string; data: string }): Promise<{ ok: boolean; error?: string; path?: string }>;
    stage(options: { archive: string; manifest: string; signature: string }): Promise<StagedBundle>;
    activate(options: { version: string }): Promise<{ ok: boolean; error?: string }>;
    rollback(): Promise<{ ok: boolean; error?: string }>;
  };
  fetchText(url: string): Promise<string>;
  fetchBytes(url: string): Promise<Uint8Array>;
  toBase64(bytes: Uint8Array): string;
}

export interface ClientAssetsProgress {
  phase: "idle" | "checking" | "downloading" | "staging" | "ready" | "error";
  error?: ClientAssetsError | string;
  version?: string;
}

/**
 * Check -> download -> native stage. Activation is deliberately separate: the caller
 * decides when a verified bundle may take over the current process.
 */
export class ClientAssetUpdates {
  private progress: ClientAssetsProgress = { phase: "idle" };
  private listeners = new Set<() => void>();

  constructor(private dependencies: ClientAssetsDependencies) {}

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  snapshot = () => this.progress;

  private set(next: ClientAssetsProgress) { this.progress = next; for (const listener of this.listeners) listener(); }

  /** Current native state: whether the build is configured, and which bundle is active. */
  async status(): Promise<ClientAssetsState> {
    return this.dependencies.native.status();
  }

  async check(): Promise<StagedBundle> {
    this.set({ phase: "checking" });
    try {
      const state = await this.dependencies.native.status();
      if (!state.configured) return { ok: false, error: "client_assets_not_configured" };
      const feed = parseFeed(JSON.parse(await this.dependencies.fetchText(this.dependencies.feedUrl)));
      const candidate = selectCandidate(feed, state);
      if (!candidate.ok) {
        this.set({ phase: candidate.reason === "up_to_date" ? "idle" : "error", error: candidate.reason, version: state.activeVersion });
        return { ok: false, error: candidate.reason };
      }
      const entry = candidate.entry;
      this.set({ phase: "downloading", version: entry.version });
      const [archive, manifest, signature] = await Promise.all([
        this.dependencies.fetchBytes(entry.archive),
        this.dependencies.fetchText(entry.manifest),
        this.dependencies.fetchText(entry.signature),
      ]);
      const written = await this.dependencies.native.writeArchive({ name: archiveName(entry), data: this.dependencies.toBase64(archive) });
      if (!written.ok || !written.path) throw new Error(written.error ?? "client_assets_download_failed");
      this.set({ phase: "staging", version: entry.version });
      const staged = await this.dependencies.native.stage({ archive: written.path, manifest, signature: signature.trim() });
      if (!staged.ok) { this.set({ phase: "error", error: staged.error, version: entry.version }); return staged; }
      this.set({ phase: "ready", version: staged.version });
      return staged;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.set({ phase: "error", error: message });
      return { ok: false, error: message };
    }
  }

  async activate(version: string): Promise<boolean> {
    const result = await this.dependencies.native.activate({ version });
    if (!result.ok) { this.set({ phase: "error", error: result.error }); return false; }
    this.set({ phase: "idle", version });
    return true;
  }

  async rollback(): Promise<boolean> {
    const result = await this.dependencies.native.rollback();
    this.set({ phase: "idle", version: "" });
    return result.ok;
  }
}
