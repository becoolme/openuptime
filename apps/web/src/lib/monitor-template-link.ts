import type { MonitorTemplateInput } from "./api";

export type ShareableTemplateInputs = Record<string, string | number | boolean | undefined>;

const INPUT_PARAM_PREFIX = "input.";
const inputParam = (key: string) => `${INPUT_PARAM_PREFIX}${key}`;

/** Queries and fragments can contain credentials. Never share a truncated URL pointing at a different resource. */
export function shareableUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

/** Query string for a template link. Secret inputs are deliberately never representable in it. */
export function monitorTemplateQuery(id: string, inputs: MonitorTemplateInput[], values: ShareableTemplateInputs): string {
  const params = new URLSearchParams();
  params.set("template", id);
  for (const input of inputs) {
    if (input.type === "secret") continue;
    const value = values[input.key];
    if (value === undefined || value === "") continue;
    if (input.type === "url" && !shareableUrl(value)) continue;
    params.set(inputParam(input.key), String(value));
  }
  return params.toString();
}

/** Reads non-secret input values encoded by monitorTemplateQuery; malformed numbers, booleans and URLs are ignored. */
export function monitorTemplateInputsFromQuery(search: string, inputs: MonitorTemplateInput[]): Record<string, string | number | boolean> {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const values: Record<string, string | number | boolean> = {};
  for (const input of inputs) {
    if (input.type === "secret") continue;
    const raw = params.get(inputParam(input.key));
    if (raw === null) continue;
    if (input.type === "number") {
      const value = Number(raw);
      if (Number.isFinite(value)) values[input.key] = value;
    } else if (input.type === "boolean") {
      if (raw === "true" || raw === "false") values[input.key] = raw === "true";
    } else if (input.type === "url") {
      if (shareableUrl(raw)) values[input.key] = raw;
    } else {
      values[input.key] = raw;
    }
  }
  return values;
}
