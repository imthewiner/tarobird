import { Capacitor } from "@capacitor/core";
import { clientAssets, clientAssetsAvailable } from "./client-assets.js";

// Automatic interface bundles for the Android shell. The App checks the published
// feed on launch, stages a newer signed bundle and activates it once. Everything is
// verified natively against the key pinned in the APK, so a failed or hostile feed
// can only ever leave the built-in assets in place.
const LAST_CHECK_KEY = "tarobot.clientAssets.lastCheck";
const MIN_INTERVAL_MS = 6 * 60 * 60 * 1000;

function lastCheck(): number {
  try {
    return Number(globalThis.localStorage?.getItem(LAST_CHECK_KEY) ?? 0) || 0;
  } catch {
    return 0;
  }
}

function stamp(): void {
  try {
    globalThis.localStorage?.setItem(LAST_CHECK_KEY, String(Date.now()));
  } catch {
    // A blocked storage only means the next launch checks again.
  }
}

/**
 * Runs once per process: Android, pinned key and a published feed are all required.
 * `force` skips the interval, which the settings panel uses for a manual check.
 */
export async function autoUpdateClientAssets(options: { force?: boolean } = {}): Promise<void> {
  if (Capacitor.getPlatform() !== "android" || !Capacitor.isNativePlatform()) return;
  const { available } = await clientAssetsAvailable().catch(() => ({ available: false }));
  if (!available) return;
  if (!options.force && Date.now() - lastCheck() < MIN_INTERVAL_MS) return;
  stamp();
  const staged = await clientAssets.check().catch(() => ({ ok: false } as { ok: boolean; version?: string }));
  if (!staged?.ok || !staged.version) return;
  // Activation re-points Capacitor's local server and reloads the WebView.
  await clientAssets.activate(staged.version).catch(() => false);
}