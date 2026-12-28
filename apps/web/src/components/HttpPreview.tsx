import { useState, type ReactNode } from "react";
import { t } from "../lib/i18n";
import type { JsonAssertion, KeywordMode } from "../lib/api";

export type HttpPreviewInput = {
  target: string;
  headers: Record<string, string>;
  region: string;
  timeoutMs: number;
  expectedStatus: number;
  acceptedStatuses: string | null;
  expectedLocation: string | null;
  keyword: string | null;
  keywordMode: KeywordMode;
  jsonAssertions: JsonAssertion[];
};

export type HttpPreviewState<T> = {
  key: string;
  request: number;
  result?: { request: number; value: T };
};

export function finishHttpPreview<T>(state: HttpPreviewState<T> | null, request: number, key: string, value: T): HttpPreviewState<T> | null {
  if (!state || state.request !== request || state.key !== key) return state;
  return { ...state, result: { request, value } };
}

export function visibleHttpPreview<T>(state: HttpPreviewState<T> | null, key: string): T | null {
  return state?.key === key ? state.result?.value ?? null : null;
}

export function headerRecord(rows: { k: string; v: string }[]): Record<string, string> {
  return Object.fromEntries(rows.filter((h) => h.k.trim()).map((h) => [h.k.trim(), h.v]));
}

/** What decides the response itself: while this stays the same, a received response is still worth reading and picking from. */
export function httpPreviewKey({ keyword: _k, keywordMode: _m, jsonAssertions: _a, ...request }: HttpPreviewInput): string {
  const headers = Object.fromEntries(Object.entries(request.headers).sort(([a], [b]) => a.localeCompare(b)));
  return JSON.stringify({ ...request, headers });
}

/** What was checked in that response: when this changes, the pass or fail verdict no longer describes the form. */
export function httpRulesKey({ keyword, keywordMode, jsonAssertions }: HttpPreviewInput): string {
  return JSON.stringify([keyword, keyword ? keywordMode : null, jsonAssertions]);
}

export function jsonPathFor(steps: (string | number)[]): string | null {
  let path = "$";
  for (const step of steps) {
    if (typeof step === "number") {
      path += `[${step}]`;
      continue;
    }
    if (step.length && !/[.[\]]/.test(step) && step.trim() === step) {
      path += `.${step}`;
      continue;
    }
    const quote = !step.includes('"]') ? '"' : !step.includes("']") ? "'" : null;
    if (!quote) return null;
    path += `[${quote}${step}${quote}]`;
  }
  return path;
}

export function assertionForPick(path: string, value: unknown): JsonAssertion {
  const text = value === null ? "null" : typeof value === "string" ? value : JSON.stringify(value);
  const type = value === null ? "null" as const : typeof value === "boolean" ? "boolean" as const : typeof value === "number" ? "number" as const : typeof value === "string" ? "string" as const : undefined;
  if (text.length > 500) return { path, op: "exists", value: "" };
  return { path, op: "equals", value: text, ...(type ? { type } : {}) };
}

type Selection = { path: string; value: unknown };
type Budget = { count: number; hit: boolean };

const MAX_NODES = 240;
const MAX_DEPTH = 10;
const MAX_JSON_PATH_LENGTH = 256;

function redacted(value: unknown, depth = 0): boolean {
  if (typeof value === "string") return value.includes("[redacted]") || value.includes("[email]");
  if (depth > 64 || !value || typeof value !== "object") return false;
  return Object.values(value).some((part) => redacted(part, depth + 1));
}

function shownValue(value: unknown): string {
  if (value && typeof value === "object") return Array.isArray(value) ? "[…]" : "{…}";
  const text = JSON.stringify(value) ?? String(value);
  return text.length > 160 ? `${text.slice(0, 157)}…` : text;
}

function jsonNode(value: unknown, name: string | number, steps: (string | number)[], depth: number, selected: Selection | null, select: (s: Selection) => void, budget: Budget): ReactNode {
  if (budget.count >= MAX_NODES) {
    budget.hit = true;
    return null;
  }
  budget.count++;
  const path = jsonPathFor(steps);
  const label = name === "$" ? "$" : typeof name === "number" ? `[${name}]` : JSON.stringify(name);
  const hidden = redacted(value) || steps.some((step) => typeof step === "string" && (step.includes("[redacted]") || step.includes("[email]")));
  const canPick = path !== null && path.length <= MAX_JSON_PATH_LENGTH && !hidden;
  const picked = selected?.path === path;
  const row = (
    <div className="jp-row" style={{ paddingLeft: depth * 14 }} key={`row-${depth}-${String(name)}`}>
      <span className="jp-key">{label}</span>
      {canPick ? (
        <button type="button" className={`jp-val${picked ? " on" : ""}`} title={path ?? undefined} aria-label={`${t("Pick JSON value")} ${path ?? ""}`} onClick={() => path && select({ path, value })}>{shownValue(value)}</button>
      ) : (
        <span className="jp-val jp-off" title={hidden ? t("Redacted values cannot be picked") : t("This key cannot be written as a JSON path")}>{shownValue(value)}</span>
      )}
    </div>
  );
  if (!value || typeof value !== "object" || depth >= MAX_DEPTH) return row;
  const entries = Array.isArray(value) ? value.map((part, index) => [index, part] as const) : Object.entries(value);
  return (
    <div key={`node-${depth}-${String(name)}`}>
      {row}
      {entries.map(([key, part]) => jsonNode(part, key, [...steps, key], depth + 1, selected, select, budget))}
    </div>
  );
}

export function HttpResponsePicker({ body, truncated, onAssert, onWatch }: { body: string; truncated: boolean; onAssert: (s: Selection) => string; onWatch: (s: Selection) => string }) {
  const [selected, setSelected] = useState<Selection | null>(null);
  // what the last pick did, since the rows it fills are further down the form
  const [note, setNote] = useState("");
  const choose = (s: Selection) => { setSelected(s); setNote(""); };
  let json: unknown;
  let valid = false;
  if (!truncated) {
    try {
      json = JSON.parse(body);
      valid = true;
    } catch {
      valid = false;
    }
  }
  const empty = body.trim() === "";
  const budget: Budget = { count: 0, hit: false };
  const tree = valid ? jsonNode(json, "$", [], 0, selected, choose, budget) : null;
  const chooseAssert = () => {
    if (!selected) return;
    setNote(onAssert(selected));
    setSelected(null);
  };
  const chooseWatch = () => {
    if (!selected) return;
    setNote(onWatch(selected));
    setSelected(null);
  };
  return (
    <div className="jp">
      {truncated && <p className="muted" role="status">{t("The response is truncated, so JSON fields cannot be picked safely.")}</p>}
      {!truncated && empty && <p className="muted">{t("The response body is empty.")}</p>}
      {!truncated && !empty && !valid && <p className="muted" role="status">{t("The response is not valid JSON, so fields cannot be picked.")}</p>}
      {valid && !selected && !note && <p className="muted">{t("Click a value to check it or be notified when it changes.")}</p>}
      {valid && <div className="jp-tree" role="group" aria-label={t("JSON response fields")}>{tree}{budget.hit && <div className="jp-row jp-more">…</div>}</div>}
      {valid && selected && (
        <div className="jp-actions">
          <code>{selected.path}</code>
          <span className="muted">{shownValue(selected.value)}</span>
          <button type="button" className="btn primary" onClick={chooseAssert}>{t("Assert")}</button>
          <button type="button" className="btn" onClick={chooseWatch}>{t("Notify on change")}</button>
        </div>
      )}
      <p className="jp-note" role="status">{note}</p>
      <details className="jp-rawwrap">
        <summary>{t("Raw redacted response")}</summary>
        <pre className="jp-raw">{body}</pre>
      </details>
    </div>
  );
}
