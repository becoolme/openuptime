import type { CheckInput } from "./checker";
import { API_FLOW_CAPABILITY } from "./api-flow";
import { BODY_CHANGES_CAPABILITY, FIELD_CHANGES_CAPABILITY } from "./field-changes";
import { HTTP_REQUEST_CAPABILITY } from "./http-request";
import { JSON_ASSERT_CAPABILITY, JSON_ASSERT_V2_CAPABILITY, JSON_ASSERT_V3_CAPABILITY, needsAssertV2, needsAssertV3 } from "./json-assert";
import { isPatternMode, KEYWORD_REGEX_CAPABILITY } from "./keyword";
import { ICMP_PING_CAPABILITY } from "./ping";
import { MCP_MONITOR_CAPABILITY } from "./probe-protocol";
import { MONITOR_METRICS_CAPABILITY } from "./monitor-metric-schema";
import { HTTP_RESPONSE_PREVIEW_CAPABILITY } from "./response-preview";
import { STATUS_SPEC_CAPABILITY } from "./status-spec";

/** What a probe says about itself, and what a check needs of it. Shared by the scheduler and the health view. */
export type ProbeAdvertisement = { version: string | null; capabilities: string[] | null };

/** Parses a probe's capability answer; an older probe has no version and yields null rather than a guess. */
export function parseProbeAdvertisement(value: unknown): ProbeAdvertisement | null {
  const o = value as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  // Probe metadata goes to every reader of this view. Keep identifiers, never arbitrary response text or URLs.
  const raw = o.capabilities;
  const capabilities = Array.isArray(raw)
    ? [...new Set(raw.filter((v): v is string => typeof v === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(v)))].slice(0, 64)
    : null;
  const label = typeof o.version === "string" ? o.version.trim() : "";
  const version = label.length <= 40 && /^v?\d+\.\d+\.\d+(?:[-+][a-z0-9.+-]+)?$/i.test(label) ? label : null;
  return { version, capabilities };
}

export type CapabilityNeed = { capability: string; reason: string };

export type CapabilityInput = Pick<CheckInput, "type" | "method" | "requestBody" | "acceptedStatuses" | "keyword" | "keywordMode" | "jsonAssertions" | "changePaths" | "metrics" | "apiFlow" | "captureResponse">;

/** What a probe must advertise before it can run this check, with the concise reason an operator sees when it cannot. */
export function capabilityNeeds(input: CapabilityInput): CapabilityNeed[] {
  const needs: CapabilityNeed[] = [];
  if (input.type === "mcp") needs.push({ capability: MCP_MONITOR_CAPABILITY, reason: "Probe upgrade required for MCP monitoring" });
  if (input.type === "http" && (input.requestBody || !["GET", "HEAD", "POST"].includes(input.method))) needs.push({ capability: HTTP_REQUEST_CAPABILITY, reason: "Probe upgrade required for HTTP request bodies and methods" });
  if (input.type === "http" && input.changePaths?.includes("$")) needs.push({ capability: BODY_CHANGES_CAPABILITY, reason: "Probe upgrade required for whole-response change alerts" });
  if (input.type === "http" && input.changePaths?.length) needs.push({ capability: FIELD_CHANGES_CAPABILITY, reason: "Probe upgrade required for field change alerts" });
  if (input.type === "http" && input.metrics?.length) needs.push({ capability: MONITOR_METRICS_CAPABILITY, reason: "Probe upgrade required for numeric metric readings" });
  if (input.type === "http" && input.jsonAssertions?.length) needs.push({ capability: JSON_ASSERT_CAPABILITY, reason: "Probe upgrade required for JSON assertions" });
  if (input.type === "http" && input.jsonAssertions?.some(needsAssertV2)) needs.push({ capability: JSON_ASSERT_V2_CAPABILITY, reason: "Probe upgrade required for typed JSON assertions and assertions limited to a status" });
  if (input.type === "http" && input.jsonAssertions?.some(needsAssertV3)) needs.push({ capability: JSON_ASSERT_V3_CAPABILITY, reason: "Probe upgrade required for null JSON assertions" });
  if (input.type === "http" && input.acceptedStatuses) needs.push({ capability: STATUS_SPEC_CAPABILITY, reason: "Probe upgrade required for status lists and ranges" });
  if (input.keyword && isPatternMode(input.keywordMode)) needs.push({ capability: KEYWORD_REGEX_CAPABILITY, reason: "Probe upgrade required for keyword patterns" });
  if (input.type === "http" && input.apiFlow?.steps.length) needs.push({ capability: API_FLOW_CAPABILITY, reason: "Probe upgrade required for multi-step API checks" });
  if (input.type === "http" && input.captureResponse) needs.push({ capability: HTTP_RESPONSE_PREVIEW_CAPABILITY, reason: "Probe upgrade required for response previews" });
  // A probe offers ping only where it can send ICMP; an old probe and one without permission look the same.
  if (input.type === "ping") needs.push({ capability: ICMP_PING_CAPABILITY, reason: "This probe cannot run ping checks" });
  return needs;
}

/** Removes URLs, endpoint addresses, secrets and control characters before a probe error becomes operator-visible text. */
export function probeReason(value: string, secrets: string[] = []): string {
  let text = value;
  for (const secret of secrets) if (secret) text = text.split(secret).join("[probe]");
  return text
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[probe]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, "[probe]")
    .replace(/\[[0-9a-f:]{2,}\](?::\d+)?/gi, "[probe]")
    .replace(/\blocalhost(?::\d+)?\b/gi, "[probe]")
    .replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 240);
}
