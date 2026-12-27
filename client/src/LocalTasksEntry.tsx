import { ListTodo } from "lucide-react";
import { useState, useSyncExternalStore } from "react";
import { t } from "./i18n.js";
import {
  getLocalTaskProviderSnapshot, localTaskProviderConnection, subscribeLocalTaskProvider,
} from "./local-task-provider.js";
import { TaskBoardPanel } from "./TaskBoardPanel.js";

/** Standalone external-task entry for the unpaired/pairing screen. It uses the
 * device-local direct provider so a phone or desktop can still view and manage
 * tasks before any Host connection exists. */
export function LocalTasksEntry({ onSaved }: { onSaved?: () => void }) {
  const local = useSyncExternalStore(subscribeLocalTaskProvider, getLocalTaskProviderSnapshot, getLocalTaskProviderSnapshot);
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="pairing-local-tasks-entry" onClick={() => setOpen(true)}>
      <ListTodo size={15} aria-hidden="true"/><span>{local.configured ? t("外部任务") : t("配置本机外部任务")}</span>
    </button>
    {open && <TaskBoardPanel key={`local-entry:${local.revision}`} connection={localTaskProviderConnection}
      localProvider={!local.configured} actionsAvailable attachmentsAvailable controlAvailable
      close={() => setOpen(false)} onLocalProviderSaved={() => { onSaved?.(); }}/>}
  </>;
}
