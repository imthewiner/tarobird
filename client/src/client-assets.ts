import { Capacitor, registerPlugin } from "@capacitor/core";
import { ClientAssetUpdates, type ClientAssetsDependencies, type ClientAssetsState, type StagedBundle } from "./asset-updates.js";

interface NativeClientAssets {
  status(): Promise<ClientAssetsState>;
  writeArchive(options: { name: string; data: string }): Promise<{ ok: boolean; error?: string; path?: string }>;
  stage(options: { archive: string; manifest: string; signature: string }): Promise<StagedBundle>;
  activate(options: { version: string }): Promise<{ ok: boolean; error?: string }>;
  rollback(): Promise<{ ok: boolean; error?: string }>;
}

/** Asset bundles are Android-only today: the shell owns the WebView's base path. */
export const isAndroidClientAssets = () => Capacitor.isNativePlatform() && Capacitor.getPlatform() === "android";

/**
 * Feed location: the build-time `VITE_CLIENT_ASSETS_FEED` wins, otherwise this
 * distribution's own static channel, which the desktop host mirrors onto the local
 * server. A saved value in the App overrides both, so a build without a channel can
 * still be pointed at one.
 */
export const DEFAULT_CLIENT_ASSETS_FEED = "http://192.168.0.144:8790/client-assets/latest.json";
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

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let at = 0; at < bytes.length; at += chunk) binary += String.fromCharCode(...bytes.subarray(at, at + chunk));
  return btoa(binary);
}

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url, { cache: "no-store", credentials: "omit" });
  if (!response.ok) throw new Error(`client_assets_feed_http_${response.status}`);
  return response.text();
}

async function fetchBytes(url: string): Promise<Uint8Array> {
  const response = await fetch(url, { cache: "no-store", credentials: "omit" });
  if (!response.ok) throw new Error("client_assets_download_failed");
  return new Uint8Array(await response.arrayBuffer());
}

const dependencies: ClientAssetsDependencies = {
  get feedUrl() { return clientAssetsFeed(); },
  native,
  fetchText,
  fetchBytes,
  toBase64,
};

export const clientAssets = new ClientAssetUpdates(dependencies);

/** Whether the UI should offer bundles at all: Android shell, pinned key, published feed. */
export async function clientAssetsAvailable(): Promise<{ available: boolean; state?: ClientAssetsState }> {
  if (!isAndroidClientAssets() || !clientAssetsFeed()) return { available: false };
  try {
    const state = await clientAssets.status();
    return { available: state.configured, state };
  } catch {
    return { available: false };
  }
}
