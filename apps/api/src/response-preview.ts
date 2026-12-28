import { isSecretName, redactText } from "./diagnosis";

export const HTTP_RESPONSE_PREVIEW_CAPABILITY = "http-response-preview-v1";
export const RESPONSE_PREVIEW_READ_BYTES = 32 * 1024;
export const RESPONSE_PREVIEW_BODY_BYTES = 16 * 1024;

export type ResponsePreview = { body: string; truncated: boolean };

const bytes = (text: string) => new TextEncoder().encode(text);
const REDACTED = "[redacted]";
const MAX_JSON_DEPTH = 64;

/** Decodes at most `max` bytes; replacement characters added at a cut multibyte sequence may never grow the answer past it. */
function decodeBounded(input: Uint8Array, max: number): string {
  for (let end = Math.min(input.byteLength, max); end >= 0; end--) {
    const text = new TextDecoder().decode(input.subarray(0, end));
    if (bytes(text).byteLength <= max) return text;
  }
  return "";
}

function boundedText(text: string, max: number) {
  const encoded = bytes(text);
  return encoded.byteLength <= max ? text : decodeBounded(encoded, max);
}

/** Enough extra input that a secret starting inside the bounded prefix is still complete when it is replaced. */
function redactionInputLimit(secrets: string[]) {
  return RESPONSE_PREVIEW_READ_BYTES + Math.max(0, ...secrets.map((secret) => bytes(secret).byteLength));
}

/**
 * Redact a parsed JSON value without changing the document's shape. In particular, an exact secret echoed as a number
 * becomes the redaction marker as a string instead of invalidating the JSON syntax around it.
 */
function redactJson(value: unknown, secrets: string[], depth: number, state: { truncated: boolean }): unknown {
  if (typeof value === "string") {
    const inputLimit = redactionInputLimit(secrets);
    if (bytes(value).byteLength > inputLimit) {
      state.truncated = true;
      return redactText(boundedText(value, inputLimit), secrets);
    }
    return redactText(value, secrets);
  }
  if (typeof value === "number" || typeof value === "boolean") return secrets.includes(String(value)) ? REDACTED : value;
  if (!value) return value;
  if (depth >= MAX_JSON_DEPTH) {
    state.truncated = true;
    return "[truncated]";
  }
  if (Array.isArray(value)) return value.map((part) => redactJson(part, secrets, depth + 1, state));
  if (typeof value !== "object") return value;
  const out: Record<string, unknown> = Object.create(null);
  for (const [key, part] of Object.entries(value)) {
    const cleanKey = redactText(key, secrets);
    let outKey = cleanKey;
    for (let n = 1; Object.hasOwn(out, outKey); n++) outKey = `${cleanKey}_${n}`;
    out[outKey] = isSecretName(key) || isSecretName(cleanKey) ? REDACTED : redactJson(part, secrets, depth + 1, state);
  }
  return out;
}

/**
 * A response safe to show once in the monitor form. Valid JSON is redacted as JSON, so redacting an unquoted number or
 * boolean cannot turn valid JSON into invalid JSON; other bodies are cut before free-text redaction. The encoded result
 * is capped after redaction as well as before it because replacing a short secret can make text longer.
 */
export function responsePreviewOf(body: string, secrets: string[]): ResponsePreview {
  try {
    const parsed: unknown = JSON.parse(body);
    const state = { truncated: false };
    const clean = JSON.stringify(redactJson(parsed, secrets, 0, state));
    const encoded = bytes(clean);
    const truncated = state.truncated || encoded.byteLength > RESPONSE_PREVIEW_BODY_BYTES;
    return { body: truncated ? decodeBounded(encoded, RESPONSE_PREVIEW_BODY_BYTES) : clean, truncated };
  } catch {
    // Not JSON: redact only the bounded prefix rather than running free-text patterns over the whole checked response.
  }
  const source = bytes(body);
  const inputLimit = redactionInputLimit(secrets);
  const readTruncated = source.byteLength >= RESPONSE_PREVIEW_READ_BYTES;
  const prefix = decodeBounded(source, inputLimit);
  const clean = redactText(prefix, secrets);
  const encoded = bytes(clean);
  const truncated = readTruncated || encoded.byteLength > RESPONSE_PREVIEW_BODY_BYTES;
  return {
    body: truncated ? decodeBounded(encoded, RESPONSE_PREVIEW_BODY_BYTES) : clean,
    truncated,
  };
}

export function validResponsePreview(value: unknown): ResponsePreview | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as { body?: unknown; truncated?: unknown };
  if (typeof v.body !== "string" || typeof v.truncated !== "boolean") return undefined;
  if (bytes(v.body).byteLength > RESPONSE_PREVIEW_BODY_BYTES) return undefined;
  return { body: v.body, truncated: v.truncated };
}
