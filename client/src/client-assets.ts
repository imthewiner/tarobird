import { Capacitor, registerPlugin } from "@capacitor/core";
import { ClientAssetUpdates, type ClientAssetsDependencies, type ClientAssetsState, type StagedBundle } from "./asset-updates.js";
import { invoke, isElectron } from "./desktop-bridge.js";

interface NativeClientAssets {
  status(): Promise<ClientAssetsState>;
  writeArchive(options: { name: string; data: string }): Promise<{ ok: boolean; error?: string; path?: string }>;
  stage(options: { archive: string; manifest: string; signature: string }): Promise<StagedBundle>;
  activate(options: { version: string }): Promise<{ ok: boolean; error?: string }>;
  rollback(): Promise<{ ok: boolean; error?: string }>;
}

/** Asset bundles are supported by the Android shell and the Electron desktop shell. */
export const isAndroidClientAssets = () => Capacitor.isNativePlatform() && Capacitor.getPlatform() === "android";
export const isElectronClientAssets = () => isElectron();
export const isClientAssetsSupported = () => isAndroidClientAssets() || isElectronClientAssets();

/**
 * Feed locations: the build-time `VITE_CLIENT_ASSETS_FEED` wins, otherwise this
 * distribution's static channel. The public HTTPS mirror is tried first so the App
 * updates off the local network too; the plain-HTTP LAN address is the fallback when
 * that mirror is unavailable. A saved value in the App overrides both.
 */
export const CLIENT_ASSETS_FEEDS = [
  "https://8790.test.dxkj.online/client-assets/latest.json",
  "http://192.168.0.144:8790/client-assets/latest.json",
];
export const DEFAULT_CLIENT_ASSETS_FEED = CLIENT_ASSETS_FEEDS[0];
const FEED_KEY = "tarobot.clientAssets.feed";

export function clientAssetsFeed(): string {
  let saved = "";
  try {
    saved = globalThis.localStorage?.getItem(FEED_KEY) ?? "";
  } catch {
    saved = "";
  }
  return (saved || import.meta.env.VITE_CLIENT_ASSETS_FEED || DEFAULT_CLIENT_ASSETS_FEED).trim();
}

/** Every address worth trying, in order, without the one already chosen. */
export function clientAssetsFeedFallbacks(): string[] {
  const chosen = clientAssetsFeed();
  return CLIENT_ASSETS_FEEDS.filter(url => url !== chosen);
}

/** Empty hides the feature for this device; the built-in channel comes back on update. */
export function setClientAssetsFeed(url: string): void {
  try {
    if (url.trim()) globalThis.localStorage?.setItem(FEED_KEY, url.trim());
    else globalThis.localStorage?.removeItem(FEED_KEY);
  } catch {
    // Storage is optional; the compiled-in channel still works.
  }
}

const native = registerPlugin<NativeClientAssets>("TaroBotClientAssets");

const electronNative: NativeClientAssets = {
  status: () => invoke<ClientAssetsState>("client_assets_status", {}),
  writeArchive: options => invoke("client_assets_write_archive", options),
  stage: options => invoke<StagedBundle>("client_assets_stage", options),
  activate: options => invoke("client_assets_activate", options),
  rollback: () => invoke("client_assets_rollback", {}),
};

function nativeClientAssets(): NativeClientAssets {
  return isElectronClientAssets() ? electronNative : native;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let at = 0; at < bytes.length; at += chunk) binary += String.fromCharCode(...bytes.subarray(at, at + chunk));
  return btoa(binary);
}

/** The feed alone falls back between mirrors; bundle URLs come from the feed that answered. */
async function fetchText(url: string): Promise<string> {
  const candidates = url === clientAssetsFeed() ? [url, ...clientAssetsFeedFallbacks()] : [url];
  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      const response = await fetch(candidate, { cache: "no-store", credentials: "omit" });
      if (!response.ok) throw new Error(`client_assets_feed_http_${response.status}`);
      return await response.text();
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("client_assets_feed_unreachable");
}

async function fetchBytes(url: string): Promise<Uint8Array> {
  const response = await fetch(url, { cache: "no-store", credentials: "omit" });
  if (!response.ok) throw new Error("client_assets_download_failed");
  return new Uint8Array(await response.arrayBuffer());
}

const dependencies: ClientAssetsDependencies = {
  get feedUrl() { return clientAssetsFeed(); },
  get native() { return nativeClientAssets(); },
  fetchText,
  fetchBytes,
  toBase64,
};

export const clientAssets = new ClientAssetUpdates(dependencies);

/** Whether the UI should offer bundles at all: supported shell, pinned key, published feed. */
export async function clientAssetsAvailable(): Promise<{ available: boolean; state?: ClientAssetsState }> {
  if (!isClientAssetsSupported() || !clientAssetsFeed()) return { available: false };
  try {
    const state = await nativeClientAssets().status();
    return { available: state.configured, state };
  } catch {
    return { available: false };
  }
}
