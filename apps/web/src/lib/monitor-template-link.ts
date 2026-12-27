import type { MonitorTemplateInput } from "./api";

export type ShareableTemplateInputs = Record<string, string | number | boolean | undefined>;

/** Query string for a template link. Secret inputs are deliberately never representable in it. */
export function monitorTemplateQuery(id: string, inputs: MonitorTemplateInput[], values: ShareableTemplateInputs): string {
  const params = new URLSearchParams();
  params.set("template", id);
  for (const input of inputs) {
    if (input.type === "secret") continue;
    const value = values[input.key];
    if (value === undefined || value === "") continue;
    params.set(input.key, String(value));
  }
  return params.toString();
}

/** Reads non-secret input values encoded by monitorTemplateQuery; malformed numbers and booleans are ignored. */
export function monitorTemplateInputsFromQuery(search: string, inputs: MonitorTemplateInput[]): Record<string, string | number | boolean> {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const values: Record<string, string | number | boolean> = {};
  for (const input of inputs) {
    if (input.type === "secret") continue;
    const raw = params.get(input.key);
    if (raw === null) continue;
    if (input.type === "number") {
      const value = Number(raw);
      if (Number.isFinite(value)) values[input.key] = value;
    } else if (input.type === "boolean") {
      if (raw === "true" || raw === "false") values[input.key] = raw === "true";
    } else {
      values[input.key] = raw;
    }
  }
  return values;
}
