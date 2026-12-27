import { describe, expect, it, vi } from "vitest";
import {
  ClientAssetUpdates,
  CLIENT_ASSETS_APP_ID,
  archiveName,
  parseFeed,
  selectCandidate,
  type ClientAssetsDependencies,
  type ClientAssetsFeedEntry,
  type ClientAssetsState,
} from "../src/asset-updates.js";

const entry: ClientAssetsFeedEntry = {
  version: "1.9.1",
  archive: "https://example.test/client-assets-1.9.1.zip",
  manifest: "https://example.test/manifest.json",
  signature: "https://example.test/manifest.sig",
  digest: "a".repeat(64),
};

const state = (overrides: Partial<ClientAssetsState> = {}): ClientAssetsState => ({
  configured: true,
  appVersionCode: 2026120801,
  activeVersion: "",
  activeAt: 0,
  serverBasePath: "",
  ...overrides,
});

const feed = (android: Partial<ClientAssetsFeedEntry> = {}, desktop?: Partial<ClientAssetsFeedEntry>) => ({
  format: 1,
  appId: CLIENT_ASSETS_APP_ID,
  android: { ...entry, ...android },
  ...(desktop ? { desktop: { ...entry, ...desktop } } : {}),
});

const desktopState = (overrides: Partial<ClientAssetsState> = {}): ClientAssetsState => state({
  platform: "desktop", appVersion: "1.9.0", appVersionCode: 0, ...overrides,
});

function dependencies(overrides: Partial<ClientAssetsDependencies> = {}): ClientAssetsDependencies {
  const native = {
    status: vi.fn(async () => state()),
    writeArchive: vi.fn(async () => ({ ok: true, path: "/data/user/0/app/cache/client-assets/x.zip" })),
    stage: vi.fn(async () => ({ ok: true, version: "1.9.1", path: "/data/user/0/app/files/client-assets/versions/1.9.1" })),
    activate: vi.fn(async () => ({ ok: true })),
    rollback: vi.fn(async () => ({ ok: true })),
  };
  return {
    feedUrl: "https://example.test/latest.json",
    native,
    fetchText: vi.fn(async (url: string) => (url.endsWith(".sig") ? "c2lnbmF0dXJl\n" : JSON.stringify(feed()))),
    fetchBytes: vi.fn(async () => new Uint8Array([1, 2, 3])),
    toBase64: vi.fn(() => "AQID"),
    ...overrides,
  };
}

describe("parseFeed", () => {
  it("accepts the documented shape", () => {
    expect(parseFeed(feed()).android?.version).toBe("1.9.1");
  });

  it("rejects another app and an unknown format", () => {
    expect(() => parseFeed({ ...feed(), appId: "com.other" })).toThrow(/wrong_app/);
    expect(() => parseFeed({ ...feed(), format: 2 })).toThrow(/unsupported_format/);
  });
});

describe("selectCandidate", () => {
  it("offers a newer bundle", () => {
    const result = selectCandidate(parseFeed(feed()), state());
    expect(result.ok).toBe(true);
  });

  it("reports up_to_date when the active version matches", () => {
    const result = selectCandidate(parseFeed(feed()), state({ activeVersion: "1.9.1" }));
    expect(result).toEqual({ ok: false, reason: "up_to_date" });
  });

  it("refuses a bundle for a newer or older APK", () => {
    const older = selectCandidate(parseFeed(feed({ minAppVersionCode: 2026120899 })), state());
    expect(older).toEqual({ ok: false, reason: "client_assets_app_too_old" });
    const newer = selectCandidate(parseFeed(feed({ maxAppVersionCode: 2026120700 })), state());
    expect(newer).toEqual({ ok: false, reason: "client_assets_app_too_new" });
  });

  it("rejects an incomplete entry", () => {
    expect(() => selectCandidate({ format: 1, appId: CLIENT_ASSETS_APP_ID, android: { ...entry, digest: "" } }, state())).toThrow(/invalid_feed/);
  });

  it("ignores desktop semantic bounds on Android and inherits the APK version gate", () => {
    const legacyAndroid = state({ appVersion: undefined, appVersionCode: 2026122501 });
    const result = selectCandidate(parseFeed(feed({ version: "1.9.9", minAppVersion: "1.9.0", minAppVersionCode: 2026121301 })), legacyAndroid);
    expect(result).toMatchObject({ ok: true, entry: { version: "1.9.9" } });
    const tooOld = selectCandidate(parseFeed(feed({ version: "1.9.9", minAppVersion: "9.0.0", minAppVersionCode: 2026122600 })), legacyAndroid);
    expect(tooOld).toEqual({ ok: false, reason: "client_assets_app_too_old" });
  });

  it("selects the desktop entry on Electron and ignores Android version codes", () => {
    const first = selectCandidate(parseFeed(feed({ version: "1.9.6", minAppVersionCode: 9999999999 }, { version: "1.9.7" })), desktopState());
    expect(first).toMatchObject({ ok: true, entry: { version: "1.9.7" } });
    const old = selectCandidate(parseFeed(feed({}, { version: "1.9.7", minAppVersion: "2.0.0" })), desktopState());
    expect(old).toEqual({ ok: false, reason: "client_assets_app_too_old" });
    const newer = selectCandidate(parseFeed(feed({}, { version: "1.9.7", maxAppVersion: "1.8.9" })), desktopState());
    expect(newer).toEqual({ ok: false, reason: "client_assets_app_too_new" });
  });
});

describe("archiveName", () => {
  it("is content addressed and path safe", () => {
    expect(archiveName({ ...entry, version: "../1.9.1 beta" })).toBe(`client-assets-.._1.9.1_beta-${"a".repeat(16)}.zip`);
  });
});

describe("ClientAssetUpdates", () => {
  it("downloads and stages the offered bundle", async () => {
    const deps = dependencies();
    const updates = new ClientAssetUpdates(deps);
    const staged = await updates.check();
    expect(staged.ok).toBe(true);
    expect(deps.native.writeArchive).toHaveBeenCalledWith({ name: archiveName(entry), data: "AQID" });
    expect(deps.native.stage).toHaveBeenCalledWith(expect.objectContaining({ archive: expect.stringContaining("x.zip"), signature: "c2lnbmF0dXJl" }));
    expect(updates.snapshot()).toMatchObject({ phase: "ready", version: "1.9.1" });
  });

  it("stays idle when the device already runs the offered version", async () => {
    const deps = dependencies();
    deps.native.status = vi.fn(async () => state({ activeVersion: "1.9.1" }));
    const updates = new ClientAssetUpdates(deps);
    expect(await updates.check()).toEqual({ ok: false, error: "up_to_date" });
    expect(updates.snapshot()).toMatchObject({ phase: "idle", error: "up_to_date", version: "1.9.1" });
    expect(deps.native.writeArchive).not.toHaveBeenCalled();
  });

  it("surfaces a native verification failure without activating", async () => {
    const deps = dependencies();
    deps.native.stage = vi.fn(async () => ({ ok: false, error: "client_assets_invalid_signature" }));
    const updates = new ClientAssetUpdates(deps);
    const staged = await updates.check();
    expect(staged).toEqual({ ok: false, error: "client_assets_invalid_signature" });
    expect(updates.snapshot().phase).toBe("error");
    expect(deps.native.activate).not.toHaveBeenCalled();
  });

  it("does nothing when the build has no pinned key", async () => {
    const deps = dependencies();
    deps.native.status = vi.fn(async () => state({ configured: false }));
    const updates = new ClientAssetUpdates(deps);
    expect(await updates.check()).toEqual({ ok: false, error: "client_assets_not_configured" });
  });

  it("runs the same download and native stage flow on the desktop shell", async () => {
    const deps = dependencies();
    deps.native.status = vi.fn(async () => desktopState());
    deps.fetchText = vi.fn(async (url: string) => (url.endsWith(".sig") ? "c2lnbmF0dXJl\n" : JSON.stringify(feed({ version: "1.9.6" }, { version: "1.9.1" }))));
    deps.native.stage = vi.fn(async () => ({ ok: true, version: "1.9.1", path: "/state/client-assets/versions/1.9.1" }));
    const updates = new ClientAssetUpdates(deps);
    const staged = await updates.check();
    expect(staged).toMatchObject({ ok: true, version: "1.9.1" });
    expect(deps.native.stage).toHaveBeenCalledWith(expect.objectContaining({ manifest: expect.stringContaining('"1.9.1"') }));
  });
});
