import { Check, X } from "lucide-react";
import { useLocale, t } from "./i18n.js";
import { taskTargetLabel, type TaskDraftProposal } from "./task-providers.js";

export type TaskArrangement = { description: string; note: string; selectedKey?: string };

/** Inline confirmation panel for a natural-language task request. It follows
 * the host catalog that produced its proposals, so a stale panel is simply
 * recomputed from the same description and clarification. */
export function TaskArrangementPanel({ arrangement, options, providerName, busy, error, onNote, onSelect, onConfirm, onCancel, onEdit }: {
  arrangement: TaskArrangement;
  options: TaskDraftProposal[];
  providerName: string;
  busy: boolean;
  error?: string;
  onNote: (note: string) => void;
  onSelect: (key: string) => void;
  onConfirm: () => void | Promise<void>;
  onCancel: () => void;
  onEdit: () => void;
}) {
  const locale = useLocale();
  void locale;
  const selected = options.find(option => option.key === arrangement.selectedKey) ?? options[0];
  return <section className="task-arrangement" aria-label={t("安排任务到 {0}", providerName)}>
    <header className="task-arrangement-head">
      <span>{t("安排任务到 {0}", providerName)}</span>
      <button type="button" className="text-button" onClick={onEdit} disabled={busy}>{t("修改描述")}</button>
      <button type="button" className="icon-button task-arrangement-close" aria-label={t("取消安排任务")} title={t("取消安排任务")} onClick={onCancel} disabled={busy}><X size={14}/></button>
    </header>
    <p className="task-arrangement-description">{arrangement.description}</p>
    {options.length
      ? <div className="task-arrangement-options" role="radiogroup" aria-label={t("候选方案")}>
        {options.map((option, index) => {
          const checked = option.key === selected?.key;
          return <button type="button" role="radio" aria-checked={checked} key={option.key}
            className={`task-arrangement-option${checked ? " is-selected" : ""}`}
            onClick={() => onSelect(option.key)}>
            <span className="task-arrangement-choice" aria-hidden="true">{checked && <Check size={13}/>}</span>
            <span className="task-arrangement-targets">
              {option.device ? <strong>@{taskTargetLabel(option.device)}</strong> : <span className="task-arrangement-none">@{t("不指定设备")}</span>}
              {option.project ? <strong>@{taskTargetLabel(option.project)}</strong> : <span className="task-arrangement-none">@{t("不指定项目")}</span>}
            </span>
            <span className="task-arrangement-title">{option.title}</span>
            {index === 0 && <em>{t("最佳匹配")}</em>}
          </button>;
        })}
      </div>
      : <p className="task-arrangement-empty" role="alert">{t("没有匹配到设备或项目，请补充说明。")}</p>}
    <label className="task-arrangement-note">{t("补充说明（可选）")}
      <input type="text" value={arrangement.note} maxLength={2000} placeholder={t("例如：在另一台设备上做")} onChange={event => onNote(event.target.value)} disabled={busy}/>
    </label>
    {error && <p className="task-arrangement-error" role="alert">{error}</p>}
    <div className="task-arrangement-actions">
      <button type="button" onClick={onCancel} disabled={busy}>{t("取消")}</button>
      <button type="button" className="primary" onClick={() => void onConfirm()} disabled={busy || !selected}>{busy ? t("正在下发…") : t("确认下发")}</button>
    </div>
  </section>;
}
