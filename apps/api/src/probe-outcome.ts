import { sanitizeDiagnosis, sanitizeSteps } from "./diagnosis";
import { fieldValuesSchema } from "./field-changes";
import { metricValuesSchema } from "./monitor-metric-schema";
import { mcpObservationSchema } from "./mcp-config";
import { validResponsePreview } from "./response-preview";
import type { CheckOutcome } from "./checker";

/**
 * The outcome a remote probe reported, checked to the same bounded shape everything else in the API expects. Extra
 * fields are dropped, so a probe cannot persist arbitrary or oversized values through a result. `inconclusive` is
 * accepted only as the explicit refusal marker the outbound probe uses for targets its local policy will not run.
 */
export function outcomeOf(v: unknown): CheckOutcome | null {
  const o = v as { ok?: unknown; statusCode?: unknown; latencyMs?: unknown; error?: unknown; mcp?: unknown; degraded?: unknown; diagnosis?: unknown; steps?: unknown; fieldValues?: unknown; metricValues?: unknown; responsePreview?: unknown } | null;
  if (!o || typeof o !== "object" || Array.isArray(o) || typeof o.ok !== "boolean") return null;
  // a probe's diagnosis is checked and cut to size like everything else it sends; older probes send none
  const diagnosis = o.ok ? undefined : sanitizeDiagnosis(o.diagnosis);
  const steps = sanitizeSteps(o.steps);
  const responsePreview = validResponsePreview(o.responsePreview);
  return {
    ...(diagnosis ? { diagnosis } : {}),
    ...(steps ? { steps } : {}),
    ...(responsePreview ? { responsePreview } : {}),
    ...(o.ok && o.fieldValues && fieldValuesSchema.safeParse(o.fieldValues).success ? { fieldValues: fieldValuesSchema.parse(o.fieldValues) } : {}),
    ...(o.ok && o.metricValues && metricValuesSchema.safeParse(o.metricValues).success ? { metricValues: metricValuesSchema.parse(o.metricValues) } : {}),
    ok: o.ok,
    ...(typeof o.degraded === "boolean" ? { degraded: o.degraded } : {}),
    ...(o.mcp && mcpObservationSchema.safeParse(o.mcp).success ? { mcp: mcpObservationSchema.parse(o.mcp) } : {}),
    ...(typeof o.statusCode === "number" ? { statusCode: o.statusCode } : {}),
    ...(typeof o.latencyMs === "number" ? { latencyMs: o.latencyMs } : {}),
    ...(typeof o.error === "string" ? { error: o.error.slice(0, 500) } : {}),
  };
}

/** The result of a job submitted by an outbound probe: a sanitized outcome, or an explicit refusal. */
export function probeJobResultOf(v: unknown): CheckOutcome | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as { inconclusive?: unknown; error?: unknown };
  if (o.inconclusive === true) {
    const error = typeof o.error === "string" && o.error.trim() ? o.error.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 240) : "Probe refused the check";
    return { ok: false, inconclusive: true, error };
  }
  return outcomeOf(v);
}
