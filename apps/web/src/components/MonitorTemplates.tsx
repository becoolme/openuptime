import { useEffect, useRef, useState } from "react";
import Modal from "@openuptime/ui/modal";
import { api, type MonitorTemplate, type MonitorTemplateDraft, type MonitorTemplateInput, type MonitorTemplateText } from "../lib/api";
import { copyText } from "../lib/copy";
import { t } from "../lib/i18n";
import { monitorTemplateInputsFromQuery, monitorTemplateQuery, shareableUrl } from "../lib/monitor-template-link";

const zh = () => typeof document !== "undefined" && document.documentElement.lang === "zh-CN";
const text = (value: MonitorTemplateText) => (zh() ? value.zh : value.en) || value.en;

type Values = Record<string, unknown>;

function defaults(inputs: MonitorTemplateInput[]): Values {
  return Object.fromEntries(inputs.filter((input) => input.default !== undefined && input.type !== "secret").map((input) => [input.key, input.default]));
}

/** Search every translation and the stable id, so the same query works in either UI language. */
export function templateMatches(template: MonitorTemplate, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [template.id, template.name.en, template.name.zh, template.description.en, template.description.zh].some((value) => value.toLowerCase().includes(needle));
}

export function InputField({ input, value, disabled, onChange }: { input: MonitorTemplateInput; value: unknown; disabled: boolean; onChange: (value: unknown) => void }) {
  const id = `mt-${input.key}`;
  const label = <label htmlFor={id}>{text(input.label)}{input.required && <b aria-hidden> *</b>}</label>;
  const description = input.description && <small className="muted" id={`${id}-help`}>{text(input.description)}</small>;
  if (input.type === "boolean") {
    return <div className="fld">{label}
      <select id={id} className="in" required={input.required} aria-describedby={description ? `${id}-help` : undefined} disabled={disabled} value={value === true ? "true" : value === false ? "false" : ""} onChange={(e) => onChange(e.target.value === "" ? undefined : e.target.value === "true")}>
        <option value="">{t("Choose…")}</option>
        <option value="true">{t("Yes")}</option>
        <option value="false">{t("No")}</option>
      </select>
      {description}
    </div>;
  }
  if (input.type === "string-list") {
    return <div className="fld">{label}
      <textarea id={id} className="in mono" rows={3} required={input.required} aria-describedby={description ? `${id}-help` : undefined} disabled={disabled} placeholder={input.placeholder ? text(input.placeholder) : undefined} value={value === undefined ? "" : String(value)} onChange={(e) => onChange(e.target.value)} />
      {description}
    </div>;
  }
  return <div className="fld">{label}
    <input
      id={id}
      className={input.type === "string" ? "in" : "in mono"}
      aria-describedby={description ? `${id}-help` : undefined}
      type={input.type === "number" ? "number" : input.type === "url" ? "url" : input.type === "secret" ? "password" : "text"}
      autoComplete={input.type === "secret" ? "off" : undefined}
      placeholder={input.placeholder ? text(input.placeholder) : undefined}
      required={input.required}
      disabled={disabled}
      value={value === undefined ? "" : String(value)}
      onChange={(e) => {
        if (input.type === "number") onChange(e.target.value === "" ? undefined : Number(e.target.value));
        else onChange(e.target.value);
      }}
    />
    {description}
  </div>;
}

/** Browse the local template catalog, fill typed inputs and expand one into the normal editable monitor form. */
export default function MonitorTemplates({ initialSearch, onClose, onDraft }: { initialSearch: string; onClose: () => void; onDraft: (draft: MonitorTemplateDraft) => void }) {
  const [templates, setTemplates] = useState<MonitorTemplate[] | null>(null);
  const [detail, setDetail] = useState<MonitorTemplate | null>(null);
  const [values, setValues] = useState<Values>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [query, setQuery] = useState("");
  const openedShared = useRef(false);

  useEffect(() => {
    api.listMonitorTemplates().then((list) => setTemplates(list.templates)).catch((e) => setError((e as Error).message));
  }, []);

  async function select(id: string, useSharedInputs = false) {
    setBusy(true); setError(""); setCopied(false);
    try {
      const template = await api.getMonitorTemplate(id);
      const shared = useSharedInputs ? monitorTemplateInputsFromQuery(initialSearch, template.inputs) : {};
      setDetail(template);
      setValues({ ...defaults(template.inputs), ...shared });
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }

  // A shared link opens the template named in the URL once the catalog has loaded.
  useEffect(() => {
    const id = new URLSearchParams(initialSearch).get("template");
    if (templates && id && !openedShared.current) {
      openedShared.current = true;
      void select(id, true);
    }
    // select is stable enough here: it only uses state setters and the fixed initialSearch prop
  }, [templates, initialSearch]);

  async function copyLink() {
    if (!shareUrl) return;
    if (await copyText(shareUrl)) setCopied(true);
  }

  async function prepare(e: React.FormEvent) {
    e.preventDefault();
    if (!detail) return;
    setBusy(true); setError("");
    try {
      const result = await api.prepareMonitorTemplate(detail.id, values);
      onDraft(result.draft);
    } catch (e) { setError((e as Error).message); setBusy(false); }
  }

  const unsafeUrl = detail?.inputs.some(({ type, key }) => type === "url" && values[key] && !shareableUrl(values[key]));
  const filteredTemplates = templates?.filter((template) => templateMatches(template, query));
  const shareUrl = detail && !unsafeUrl && typeof window !== "undefined" ? `${window.location.origin}${window.location.pathname}?${monitorTemplateQuery(detail.id, detail.inputs, values as Record<string, string | number | boolean | undefined>)}` : "";
  return <Modal onClose={onClose} title={t("Monitor templates")} closeLabel={t("Close")} dismissable={!busy} backdropClose={false} className="wide" as="form" onSubmit={prepare} footer={
    <div className="mbtns">
      {detail
        ? <>
          <button type="button" className="btn" disabled={busy} onClick={() => { setDetail(null); setValues({}); setError(""); setCopied(false); }}>{t("All templates")}</button>
          <button className="btn primary" disabled={busy}>{busy ? t("Preparing…") : t("Continue to monitor form")}</button>
        </>
        : <button type="button" className="btn" disabled={busy} onClick={onClose}>{t("Close")}</button>}
    </div>
  }>
    {error && <p className="err" role="alert">{error}</p>}
    {!detail && <>
      <p className="muted" style={{ margin: 0 }}>{t("Pick a starting point. You can change every setting before the monitor is created.")} <a href="/docs/monitor-templates" target="_blank" rel="noreferrer">{t("About templates")}</a></p>
      {templates === null && !error && <p className="muted">{t("Loading…")}</p>}
      {templates && <input className="in" type="search" value={query} aria-label={t("Search templates")} placeholder={t("Search templates")} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") e.preventDefault(); }} />}
      {filteredTemplates?.length === 0 && <p className="muted" role="status">{t("No templates match this search.")}</p>}
      <div style={{ display: "grid", gap: 10 }}>
        {filteredTemplates?.map((template) => (
          <button type="button" className="card tpl-pick" key={template.id} disabled={busy} onClick={() => void select(template.id)}>
            <b>{text(template.name)}</b>
            {template.privateReachability && <span className="chip">{t("Often on a private network")}</span>}
            <p className="muted" style={{ marginTop: 4 }}>{text(template.description)}</p>
          </button>
        ))}
      </div>
    </>}
    {detail && <>
      <div>
        <h3 style={{ marginBottom: 4 }}>{text(detail.name)}</h3>
        <p className="muted" style={{ margin: 0 }}>{text(detail.description)} <a href={`/docs/monitor-templates/${detail.id}`} target="_blank" rel="noreferrer">{t("Setup guide")}</a></p>
      </div>
      {detail.inputs.map((input) => <InputField key={input.key} input={input} value={values[input.key]} disabled={busy} onChange={(value) => { setValues((current) => ({ ...current, [input.key]: value })); setCopied(false); }} />)}
      {detail.inputs.length === 0 && <p className="muted">{t("This template has no inputs.")}</p>}
      <details className="tpl-more">
        <summary>{t("Share this filled template")}</summary>
        {unsafeUrl ? <p className="muted">{t("Share links require URLs without credentials, queries or fragments.")}</p> : <>
          <p className="muted">{t("The link opens this template with the values above. Secret values are left out.")}</p>
          <div className="tpl-share"><input className="in mono" readOnly aria-label={t("Share link")} value={shareUrl} onFocus={(e) => e.currentTarget.select()} /><button type="button" className="btn" onClick={copyLink}>{copied ? t("Copied ✓") : t("Copy")}</button></div>
        </>}
      </details>
      <details className="tpl-more">
        <summary>{t("Template definition")}</summary>
        <pre className="mono" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", fontSize: 12, background: "var(--surface-2)", padding: 12, borderRadius: 8 }}>{JSON.stringify(detail.monitor, null, 2)}</pre>
      </details>
    </>}
  </Modal>;
}
