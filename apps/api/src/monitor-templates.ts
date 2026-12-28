import { z } from "zod";
import { templateDocuments } from "@openuptime/monitor-templates";
import { creationProblem, monitorCreateSchema, type MonitorCreateInput } from "./monitor-validation";

/**
 * Version 1 monitor templates are data, never code: the only operations are replacing {{input}} placeholders and
 * including conditional array entries. The checker is not involved in expansion, so a contributor can add a JSON
 * template without changing how checks run.
 */

export type TemplateProblem = { path: string; message: string };

export class TemplateValidationError extends Error {
  problems: TemplateProblem[];
  constructor(problems: TemplateProblem[]) {
    super(problems.map((p) => `${p.path}: ${p.message}`).join("; "));
    this.name = "TemplateValidationError";
    this.problems = problems;
  }
}

const translated = z.object({
  en: z.string().trim().min(1).max(180),
  zh: z.string().trim().min(1).max(180),
}).strict();

/** The monitor create fields a version-1 template may set. Anything else is unsupported rather than silently dropped. */
export const SUPPORTED_MONITOR_SETTINGS = [
  "name", "type", "target", "method", "requestBody", "expectedStatus", "acceptedStatuses", "intervalSec", "timeoutMs",
  "failureThreshold", "recoveryThreshold", "regions", "keyword", "keywordMode", "expectedLocation", "jsonAssertions", "changePaths",
  "headers", "mcpConfig", "tags", "slowThresholdMs", "slowAlertAfter", "minRegionsFailing",
] as const;
const supported = new Set<string>(SUPPORTED_MONITOR_SETTINGS);

const inputTypes = ["string", "number", "boolean", "url", "secret", "string-list"] as const;
const inputSchema = z.object({
  key: z.string().regex(/^[a-z][A-Za-z0-9]{0,39}$/),
  type: z.enum(inputTypes),
  label: translated,
  description: translated.optional(),
  required: z.boolean().default(false),
  default: z.unknown().optional(),
  placeholder: translated.optional(),
}).strict();

const templateSchema = z.object({
  version: z.literal(1),
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/),
  name: translated,
  description: translated,
  privateReachability: z.boolean().default(false),
  listOnly: z.boolean().default(false),
  inputs: z.array(inputSchema).max(20),
  supportedSettings: z.array(z.enum(SUPPORTED_MONITOR_SETTINGS)).min(1),
  monitor: z.record(z.string(), z.unknown()),
}).strict();

export type MonitorTemplateInput = z.output<typeof inputSchema>;
export type MonitorTemplate = z.output<typeof templateSchema>;

const TOKEN = /\{\{\s*([a-z][A-Za-z0-9]{0,39})\s*\}\}/g;
const WHOLE_TOKEN = /^\{\{\s*([a-z][A-Za-z0-9]{0,39})\s*\}\}$/;

const problem = (path: string, message: string): TemplateProblem => ({ path, message });
const zodProblems = (error: z.ZodError, prefix: string) => error.issues.map((issue) => problem([prefix, ...issue.path.map(String)].filter(Boolean).join("."), issue.message));

function valueProblem(input: Pick<MonitorTemplateInput, "type">, value: unknown): string | null {
  switch (input.type) {
    case "string":
      return typeof value === "string" && value.trim() && value.length <= 500 ? null : "Use a non-empty string of at most 500 characters";
    case "secret":
      return typeof value === "string" && value.trim() && value.length <= 2000 ? null : "Use a non-empty secret of at most 2000 characters";
    case "string-list":
      return typeof value === "string" && value.trim() && value.length <= 13000 ? null : "Use a newline or comma separated list of at most 13000 characters";
    case "number":
      return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 1_000_000_000 ? null : "Use a finite number";
    case "boolean":
      return typeof value === "boolean" ? null : "Use true or false";
    case "url": {
      if (typeof value !== "string" || !value.trim() || value.length > 2048) return "Use an absolute http(s) URL";
      let url: URL;
      try { url = new URL(value); } catch { return "Use an absolute http(s) URL"; }
      if (url.protocol !== "http:" && url.protocol !== "https:") return "Use an absolute http(s) URL";
      if (url.username || url.password) return "URLs must not contain credentials; use a secret input";
      return null;
    }
  }
}

/** Root monitor settings in which this input is the whole substituted value, so its JSON type reaches the create schema. */
function wholePlaceholderFields(template: MonitorTemplate, inputKey: string): Set<string> {
  const fields = new Set<string>();
  const walk = (value: unknown, root?: string) => {
    if (typeof value === "string") {
      const whole = value.match(WHOLE_TOKEN);
      if (whole?.[1] === inputKey && root) fields.add(root);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item, root);
      return;
    }
    if (value && typeof value === "object") {
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) walk(item, root ?? key);
    }
  };
  walk(template.monitor);
  return fields;
}

/**
 * A numeric example that can satisfy every numeric setting the input wholly fills. A fixed sample such as 1 would
 * wrongly reject a required interval, while 1000 would wrongly reject one shared with a status field; trying the
 * field schema keeps catalog validation strict without making numeric inputs useless.
 */
function numericSample(template: MonitorTemplate, input: MonitorTemplateInput): number {
  const shape = monitorCreateSchema.shape as Record<string, z.ZodTypeAny>;
  const schemas = [...wholePlaceholderFields(template, input.key)].map((field) => shape[field]).filter(Boolean);
  const preferred = typeof input.default === "number" && Number.isFinite(input.default) ? input.default : undefined;
  const candidates = [...new Set([preferred, 1, 3, 200, 300, 1000, 1500, 10000, 0, 10, 60, 100, 86400].filter((value): value is number => value !== undefined))];
  return candidates.find((value) => schemas.every((schema) => schema.safeParse(value).success)) ?? preferred ?? 1;
}

function sampleValue(template: MonitorTemplate, input: MonitorTemplateInput): string | number | boolean {
  if (input.type === "string-list") return "example";
  switch (input.type) {
    case "number": return numericSample(template, input);
    case "boolean": return true;
    case "url": return "https://example.com/health";
    case "secret": return "sample-secret";
    default: return "example";
  }
}

function placeholders(text: string): { keys: string[]; malformed: boolean } {
  const keys: string[] = [];
  for (const match of text.matchAll(TOKEN)) keys.push(match[1]);
  const rest = text.replace(TOKEN, "");
  return { keys, malformed: rest.includes("{{") || rest.includes("}}") };
}

/** Whether a JSON object is the conditional array-entry form `{ "$when": booleanInput, "$value": value }`. */
function hasConditionalKeys(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) && ("$when" in value || "$value" in value);
}

/** Recursively validates substitution syntax. Secrets may only land in request headers or the request body. */
function substitutionProblems(template: MonitorTemplate): TemplateProblem[] {
  const inputs = new Map(template.inputs.map((input) => [input.key, input]));
  const problems: TemplateProblem[] = [];
  const walk = (value: unknown, path: string[], arrayItem = false) => {
    if (typeof value === "string") {
      const found = placeholders(value);
      const at = path.join(".");
      if (found.malformed) problems.push(problem(at, "Malformed substitution; use {{inputKey}}"));
      for (const key of found.keys) {
        const input = inputs.get(key);
        if (!input) problems.push(problem(at, `Unknown input "${key}"`));
        else if (input.type === "secret" && path[1] !== "headers" && path[1] !== "requestBody") {
          problems.push(problem(at, `Secret input "${key}" may only be used in headers or requestBody`));
        } else if (input.type === "string-list" && (arrayItem || !WHOLE_TOKEN.test(value))) {
          problems.push(problem(at, `List input "${key}" must fill a whole non-array field`));
        }
      }
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, [...path, String(index)], true));
      return;
    }
    if (value && typeof value === "object") {
      if (hasConditionalKeys(value)) {
        const at = path.join(".");
        const entries = Object.keys(value);
        if (!arrayItem || entries.length !== 2 || typeof value.$when !== "string" || !("$value" in value)) {
          problems.push(problem(at, 'Conditional entries may only be array items shaped as { "$when": inputKey, "$value": value }'));
        } else {
          const input = inputs.get(value.$when);
          if (!input || input.type !== "boolean") problems.push(problem(`${at}.$when`, `Conditional input "${value.$when}" must be a boolean input`));
          walk(value.$value, [...path, "$value"]);
        }
        return;
      }
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        if (key.includes("{{") || key.includes("}}")) problems.push(problem([...path, key].join("."), "Substitutions are not allowed in object keys"));
        walk(item, [...path, key]);
      }
    }
  };
  walk(template.monitor, ["monitor"]);
  return problems;
}

function validateTemplate(raw: unknown, index: number): MonitorTemplate {
  const parsed = templateSchema.safeParse(raw);
  if (!parsed.success) throw new TemplateValidationError(zodProblems(parsed.error, `catalog[${index}]`));
  const template = parsed.data;
  const problems: TemplateProblem[] = [];
  const keys = new Set<string>();
  template.inputs.forEach((input, inputIndex) => {
    const at = `inputs.${inputIndex}`;
    if (keys.has(input.key)) problems.push(problem(`${at}.key`, `Duplicate input "${input.key}"`));
    keys.add(input.key);
    if (input.type === "secret" && input.default !== undefined) problems.push(problem(`${at}.default`, "Secret inputs cannot have defaults"));
    if (input.default !== undefined) {
      const invalid = valueProblem(input, input.default);
      if (invalid) problems.push(problem(`${at}.default`, invalid));
    }
  });
  if (new Set(template.supportedSettings).size !== template.supportedSettings.length) problems.push(problem("supportedSettings", "Duplicate supported setting"));
  const declared = new Set<string>(template.supportedSettings);
  for (const key of Object.keys(template.monitor)) {
    if (!supported.has(key)) problems.push(problem(`monitor.${key}`, "Unsupported monitor setting"));
    else if (!declared.has(key)) problems.push(problem(`monitor.${key}`, "Setting is not declared in supportedSettings"));
  }
  if (template.monitor.type !== "http" && template.monitor.type !== "mcp") problems.push(problem("monitor.type", "Version 1 templates support HTTP and MCP monitors"));
  if (template.monitor.type === "mcp" && !Object.hasOwn(template.monitor, "mcpConfig")) problems.push(problem("monitor.mcpConfig", "MCP templates must define mcpConfig"));
  if (template.listOnly && template.monitor.type === "mcp") {
    const config = template.monitor.mcpConfig;
    if (config && typeof config === "object" && !Array.isArray(config) && (config as Record<string, unknown>).toolCall != null) {
      problems.push(problem("monitor.mcpConfig.toolCall", "List-only MCP templates cannot enable tool calls"));
    }
  }
  if (typeof template.monitor.target !== "string") problems.push(problem("monitor.target", "A template must define target"));
  if (typeof template.monitor.name !== "string") problems.push(problem("monitor.name", "A template must define name"));
  problems.push(...substitutionProblems(template).map((p) => ({ ...p, path: p.path })));
  if (problems.length) throw new TemplateValidationError(problems.map((p) => ({ ...p, path: `catalog[${index}].${p.path}` })));

  // Shape-check the template with one valid example of every input, so a placeholder in a numeric or boolean setting is caught at load time.
  const sample = Object.fromEntries(template.inputs.map((input) => [input.key, input.default ?? sampleValue(template, input)]));
  const check = (inputs: Record<string, unknown>, suffix: string) => {
    try {
      prepareTemplateDraft(template, inputs);
    } catch (error) {
      if (error instanceof TemplateValidationError) throw new TemplateValidationError(error.problems.map((p) => ({ ...p, path: `catalog[${index}]${suffix}.${p.path}` })));
      throw error;
    }
  };
  check(sample, "");
  // Conditional array entries can be hidden by a boolean default. Check a second shape with every boolean turned on so
  // their substituted values are validated even when the default is false.
  if (template.inputs.some((input) => input.type === "boolean")) {
    check(Object.fromEntries(template.inputs.map((input) => [input.key, input.type === "boolean" ? true : sample[input.key]])), ".boolean-inputs");
  }
  // An optional input without a default must also leave a valid draft when omitted (headers can disappear; other positions cannot).
  for (const input of template.inputs.filter((entry) => !entry.required && entry.default === undefined)) {
    const omitted = { ...sample };
    delete omitted[input.key];
    check(omitted, `.inputs.${input.key}`);
  }
  return template;
}

/** Validates a whole catalog atomically; duplicate template ids make every template unavailable rather than ambiguous. */
export function validateTemplateCatalog(rawTemplates: unknown[]): MonitorTemplate[] {
  const templates = rawTemplates.map((raw, index) => validateTemplate(raw, index));
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const template of templates) {
    if (seen.has(template.id)) duplicates.add(template.id);
    seen.add(template.id);
  }
  if (duplicates.size) throw new TemplateValidationError([...duplicates].map((id) => problem("catalog", `Duplicate template id "${id}"`)));
  return templates;
}

type InputValues = Record<string, string | number | boolean | string[]>;

const listItems = (value: string) => [...new Set(value.split(/[\n,，]/).map((item) => item.trim()).filter(Boolean))];

function readInputs(template: MonitorTemplate, raw: unknown): InputValues {
  const problems: TemplateProblem[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new TemplateValidationError([problem("inputs", "Inputs must be an object")]);
  const supplied = raw as Record<string, unknown>;
  const known = new Set(template.inputs.map((input) => input.key));
  for (const key of Object.keys(supplied)) if (!known.has(key)) problems.push(problem(`inputs.${key}`, "Unsupported input"));
  const values: InputValues = {};
  for (const input of template.inputs) {
    const rawValue = supplied[input.key];
    const missing = rawValue === undefined || (typeof rawValue === "string" && rawValue.trim() === "");
    const candidate = missing && input.default !== undefined ? input.default : rawValue;
    if (missing && input.default === undefined) {
      if (input.required) problems.push(problem(`inputs.${input.key}`, "Required input is missing"));
      else if (input.type === "string-list") values[input.key] = [];
      continue;
    }
    const invalid = valueProblem(input, candidate);
    if (invalid) {
      problems.push(problem(`inputs.${input.key}`, invalid));
      continue;
    }
    if (input.type === "string-list") {
      const items = listItems(String(candidate));
      if (!items.length) problems.push(problem(`inputs.${input.key}`, "Enter at least one item"));
      else if (items.length > 100 || items.some((item) => item.length > 128)) problems.push(problem(`inputs.${input.key}`, "Use at most 100 items, each up to 128 characters"));
      else values[input.key] = items;
    } else {
      values[input.key] = candidate as string | number | boolean;
    }
  }
  if (problems.length) throw new TemplateValidationError(problems);
  return values;
}

function substituteString(text: string, values: InputValues): unknown {
  const whole = text.match(WHOLE_TOKEN);
  if (whole) return values[whole[1]] ?? "";
  return text.replace(TOKEN, (token, key: string, at: number) => {
    const value = String(values[key] ?? "");
    // "https://host/" followed by "/path" would request "//path", which many servers answer with a 404
    return text[at + token.length] === "/" ? value.replace(/\/+$/, "") : value;
  });
}

/** Substitutes values in JSON data. Empty header values are omitted, which is how optional credentials leave no header behind. */
function substituteJson(value: unknown, values: InputValues, path: string[] = []): unknown {
  if (typeof value === "string") return substituteString(value, values);
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    value.forEach((item, index) => {
      if (hasConditionalKeys(item)) {
        if (values[String(item.$when)] === true) out.push(substituteJson(item.$value, values, [...path, String(index), "$value"]));
        return;
      }
      out.push(substituteJson(item, values, [...path, String(index)]));
    });
    return out;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const substituted = substituteJson(item, values, [...path, key]);
      // A header built around a missing optional value is meaningless even when it has a static prefix such as Bearer.
      if (path[0] === "headers" && typeof item === "string" && typeof substituted === "string") {
        const keys = [...item.matchAll(TOKEN)].map((match) => match[1]);
        if ((keys.length && keys.some((inputKey) => values[inputKey] === undefined || values[inputKey] === "")) || !substituted.trim()) continue;
      }
      out[key] = substituted;
    }
    return out;
  }
  return value;
}

/** Validation of the finished draft that does not resolve DNS or contact the target. */
function draftProblem(draft: MonitorCreateInput): string | null {
  // Check the final header values after substitution. Fetch errors can include the value, so keep them private.
  try {
    new Headers(draft.headers);
  } catch {
    return "Invalid request header name or value";
  }
  const invalid = creationProblem(draft);
  if (invalid) return invalid;
  try {
    const url = new URL(draft.target);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "Template targets require an http(s) URL";
    if (url.username || url.password) return "Template targets must not contain credentials; use a secret input and a request header";
    return null;
  } catch {
    return "Template targets require an absolute http(s) URL";
  }
}

/**
 * Expands a validated template and validates the result with the ordinary monitor-create schema. This is deliberately
 * offline work: no monitor is written, no target DNS is resolved and no request is sent to the target.
 */
export function prepareTemplateDraft(template: MonitorTemplate, rawInputs: unknown): MonitorCreateInput {
  const expanded = substituteJson(template.monitor, readInputs(template, rawInputs));
  const parsed = monitorCreateSchema.safeParse(expanded);
  if (!parsed.success) throw new TemplateValidationError(zodProblems(parsed.error, "monitor"));
  const invalid = draftProblem(parsed.data);
  if (invalid) throw new TemplateValidationError([problem("monitor", invalid)]);
  return parsed.data;
}

/** Public template metadata. Templates never carry credential values; inspect adds the declarative monitor draft. */
export function publicTemplate(template: MonitorTemplate, inspect = false) {
  return {
    version: template.version,
    id: template.id,
    name: template.name,
    description: template.description,
    privateReachability: template.privateReachability,
    listOnly: template.listOnly,
    inputs: template.inputs,
    supportedSettings: template.supportedSettings,
    ...(inspect ? { monitor: template.monitor } : {}),
  };
}

export const monitorTemplates = validateTemplateCatalog(templateDocuments);
export const monitorTemplateById = (id: string) => monitorTemplates.find((template) => template.id === id);
