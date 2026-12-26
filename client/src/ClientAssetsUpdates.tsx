import { useEffect, useState, useSyncExternalStore } from "react";
import { t, useLocale } from "./i18n.js";
import { clientAssets, clientAssetsAvailable } from "./client-assets.js";
import { CreationDialog } from "./CreationDialog.js";
import type { ClientAssetsState } from "./asset-updates.js";

/**
 * Signed interface bundles: the web layer can be replaced without shipping an APK
 * or a desktop installer. Android and Electron both show this section when configured.
 */
export function ClientAssetsUpdates() {
  useLocale();
  const progress = useSyncExternalStore(clientAssets.subscribe, clientAssets.snapshot);
  const [state, setState] = useState<ClientAssetsState | null>(null);
  const [staged, setStaged] = useState<string>();
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    let live = true;
    void clientAssetsAvailable().then(result => { if (live && result.available && result.state) setState(result.state); });
    return () => { live = false; };
  }, []);
  if (!state) return null;
  const busy = ["checking", "downloading", "staging"].includes(progress.phase);
  const upToDate = progress.error === "up_to_date";
  const check = async () => {
    const result = await clientAssets.check();
    if (result.ok && result.version) setStaged(result.version);
    else {
      setStaged(undefined);
      const refreshed = await clientAssets.status().catch(() => undefined);
      if (refreshed) setState(refreshed);
    }
  };
  const version = state.activeVersion || t("内置界面");
  return <section className="desktop-updates android-updates">
    <h3>{t("界面资源包")}</h3>
    <p>{t("当前界面：{0}", version)}</p>
    <p className="muted">{t("仅更新界面与交互逻辑，不含原生功能；完整的应用更新仍需安装安装包。")}</p>
    <p className="muted">{t("界面资源会在启动后自动检查更新；也可点击下方按钮手动检查。")}</p>
    <button disabled={busy} onClick={() => { void check(); }}>{progress.phase === "checking" ? t("检查中…") : t("检查界面更新")}</button>
    {upToDate && <p role="status">{t("当前界面已是最新")}</p>}
    {progress.phase === "downloading" && <p role="status">{t("正在下载界面资源…")}</p>}
    {progress.phase === "staging" && <p role="status">{t("正在校验界面资源…")}</p>}
    {staged && <><p>{t("新界面版本 {0}", staged)}</p><button className="primary" onClick={() => setConfirm(true)}>{t("下载并应用")}</button></>}
    {state.activeVersion && <button disabled={busy} onClick={() => { void clientAssets.rollback().then(async () => { const next = await clientAssets.status().catch(() => undefined); if (next) { setState(next); setStaged(undefined); } }); }}>{t("回退到内置界面")}</button>}
    {progress.phase === "error" && <p role="alert" className="error-text">{String(progress.error ?? "")}</p>}
    {confirm && staged && <CreationDialog title={t("应用界面资源包 {0}", staged)} close={() => setConfirm(false)} closeLabel={t("取消")} showHost={false} className="confirmation-dialog">
      <p>{t("界面会立即切换并重新加载。若新界面异常，可在这里回退到内置界面。")}</p>
      <footer><button onClick={() => setConfirm(false)}>{t("稍后再说")}</button><button className="primary" onClick={() => { setConfirm(false); void clientAssets.activate(staged); }}>{t("开始更新")}</button></footer>
    </CreationDialog>}
  </section>;
}
