import { z } from "zod";
import type { FieldChange, FieldValue } from "@openuptime/repo";
import { jsonAssertionSchema, jsonValueAt } from "./json-assert";

export const FIELD_CHANGES_CAPABILITY = "field-changes-v1";
export const BODY_CHANGES_CAPABILITY = "body-changes-v1";
export const changePathsSchema = z.array(jsonAssertionSchema.shape.path).max(10).refine(paths => new Set(paths).size === paths.length, "Each JSON path may appear once");
export const fieldValuesSchema = z.record(z.string().max(256), z.object({ found: z.boolean(), value: z.unknown().optional(), format: z.literal("text").optional() }).strict().refine(v => v.found ? v.value !== undefined : !Object.hasOwn(v, "value"))).refine(values => Object.keys(values).length <= 10 && JSON.stringify(values).length <= 16_384);
export const fieldConfigProblem = (v: { type: string; method: string; changePaths?: string[] }) => !v.changePaths?.length ? null
  : v.type !== "http" ? "Field change alerts are available for HTTP monitors only"
  : v.method === "HEAD" ? "Field change alerts need a response body; use GET instead of HEAD" : null;

/** Stable object ordering, while preserving array order and JSON value types. */
export const canonicalValue = (value: unknown): string => JSON.stringify(value, (_key, part) => part && typeof part === "object" && !Array.isArray(part)
  ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : part);

/** $ reads a JSON root or the exact text body. Non-JSON never replaces JSON subfield baselines. */
export function readFieldValues(body: string, paths: string[], contentType?: string | null): Record<string, FieldValue> | undefined {
  try {
    let doc: unknown;
    let isJson = true;
    try { doc = JSON.parse(body); } catch { isJson = false; }
    const mediaType = contentType?.split(";", 1)[0].trim().toLowerCase();
    const textRoot = !!mediaType && mediaType !== "application/json" && mediaType !== "text/json" && !mediaType.endsWith("+json");
    const read = paths.flatMap((path): [string, FieldValue][] => {
      if (path === "$" && (textRoot || !isJson)) return [[path, { found: true, value: body, format: "text" }]];
      return isJson ? [[path, jsonValueAt(doc, path)]] : [];
    });
    // a value too large for the snapshot is left out on its own: the other watched paths keep being compared
    const values: Record<string, FieldValue> = {};
    for (const [path, value] of read) {
      values[path] = value;
      if (!fieldValuesSchema.safeParse(values).success) delete values[path];
    }
    return Object.keys(values).length ? values : undefined;
  } catch { return undefined; }
}

export function changedFields(previous: Record<string, FieldValue> | null | undefined, current: Record<string, FieldValue>): FieldChange[] {
  if (!previous) return [];
  return Object.entries(current).flatMap(([path, value]) => Object.hasOwn(previous, path) && canonicalValue(previous[path]) !== canonicalValue(value)
    ? [{ path, previous: previous[path], current: value }] : []);
}
