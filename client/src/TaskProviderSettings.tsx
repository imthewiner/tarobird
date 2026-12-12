import { useEffect, useRef, useState } from "react";
import { useLocale, t } from "./i18n.js";
import type { HubConnection } from "./connection.js";
import { timeoutSignal } from "./abort-signals.js";
import { taskProviderSettingsSchema, type TaskProviderSummary } from "../../src/client-protocol/task-providers.js";

type Row = { id: string; name: string; baseUrl: string; token: string; tokenSet: boolean; enabled: boolean; defaultPriority: "P0" | "P1" | "P2" | "P3"; reachable: boolean; error?: string };

const rowsOf = (providers: TaskProviderSummary[]): Row[] => providers.map(provider => ({
  id: provider.id, name: provider.name, baseUrl: provider.baseUrl, token: "", tokenSet: provider.tokenSet,
  enabled: provider.enabled, defaultPriority: provider.defaultPriority, reachable: provider.reachable, error: provider.error,
}));

/** Owner-only settings for the task board the composer posts to. The token is
 * write-only: it is never read back, only replaced. */
export function TaskProviderSettings({ connection, online }: { connection: HubConnection; online: boolean }) {
  // Subscribes the panel to locale changes, like every other settings section.
  const locale = useLocale();
  void locale;
  const [rows, setRows] = useState<Row[]>([]);
  const [state, setState] = useState<"idle" | "loading" | "saving">("loading");
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const requestId = useRef<string | undefined>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    setState("loading");
    connection.http("/api/task-providers/settings", { signal: controller.signal })
      .then((value: unknown) => taskProviderSettingsSchema.parse(value))
      .then((value: { providers: TaskProviderSummary[] }) => { if (!controller.signal.aborted) { setRows(rowsOf(value.providers)); setState("idle"); } })
      .catch(() => { if (!controller.signal.aborted) { setError(t("无法读取任务源设置。")); setState("idle"); } });
    return () => controller.abort();
  }, [connection]);
  const change = (index: number, patch: Partial<Row>) => setRows(previous => previous.map((row, at) => at === index ? { ...row, ...patch } : row));
  const add = () => setRows(previous => previous.length >= 8 ? previous : [...previous, { id: `board${previous.length + 1}`, name: t("任务看板"), baseUrl: "http://127.0.0.1:8420", token: "", tokenSet: false, enabled: true, defaultPriority: "P2", reachable: false }]);
  const save = async () => {
    if (state === "saving" || !online) return;
    setState("saving"); setError(undefined); setSaved(false);
    // A stable id per save makes a double click idempotent on the host.
    const id = requestId.current ??= `task${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    try {
      const value = taskProviderSettingsSchema.parse(await connection.http("/api/task-providers/settings", {
        method: "PUT",
        signal: timeoutSignal(15_000),
        body: JSON.stringify({
          requestId: id,
          providers: rows.map(row => ({
            id: row.id, kind: "todolist" as const, name: row.name, baseUrl: row.baseUrl,
            enabled: row.enabled, defaultPriority: row.defaultPriority,
            ...(row.token ? { token: row.token } : {}),
          })),
        }),
      }));
      requestId.current = undefined;
      setRows(rowsOf(value.providers));
      setSaved(true);
    } catch {
      setError(t("保存失败：请检查地址是否正确、看板是否在运行。"));
    } finally { setState("idle"); }
  };
  return <>
    <div className="settings-group">
      {rows.length === 0 && <p className="settings-note muted">{t("添加一个任务源后，在输入框里输入 @ 即可选择设备或项目，发送时这条内容会变成一条任务。")}</p>}
      {rows.map((row, index) => <div key={index} className="task-provider-settings">
        <label>{t("名称")}<input value={row.name} maxLength={40} onChange={event => change(index, { name: event.target.value })}/></label>
        <label>{t("地址")}<input value={row.baseUrl} inputMode="url" placeholder="http://127.0.0.1:8420" onChange={event => change(index, { baseUrl: event.target.value })}/></label>
        <label>{t("令牌")}<input value={row.token} type="password" autoComplete="off" placeholder={row.tokenSet ? t("已保存，留空不改") : t("看板访问令牌")} onChange={event => change(index, { token: event.target.value })}/></label>
        <label>{t("默认紧急度")}<select value={row.defaultPriority} onChange={event => change(index, { defaultPriority: event.target.value as Row["defaultPriority"] })}><option value="P0">P0</option><option value="P1">P1</option><option value="P2">P2</option><option value="P3">P3</option></select></label>
        <span className={`task-provider-status${row.reachable ? "" : " is-error"}`}>{row.reachable ? t("已连接") : row.error ? t("连接失败：{0}", row.error) : t("未连接")}</span>
        <button type="button" onClick={() => setRows(previous => previous.filter((_, at) => at !== index))}>{t("移除")}</button>
      </div>)}
      <div className="settings-row">
        <button type="button" onClick={add} disabled={rows.length >= 8}>{t("添加任务源")}</button>
        <button type="button" className="primary" onClick={() => void save()} disabled={!online || state !== "idle"}>{state === "saving" ? t("保存中…") : t("保存")}</button>
      </div>
      {saved && <p className="task-provider-status" role="status">{t("已保存，输入 @ 试试。")}</p>}
      {error && <p className="task-provider-status is-error" role="alert">{error}</p>}
    </div>
    <p className="settings-note muted">{t("任务源只保存在这台主机上，令牌不会回传客户端。发布任务需要你是主机主人。")}</p>
  </>;
}