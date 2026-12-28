import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ROOT, read, walk } from "./helpers";

/**
 * The variables the code reads and the variables the example files, docker-compose.yml and wrangler.jsonc document
 * must stay the same set: a variable the code reads but compose does not pass does nothing for a Docker user, and a
 * documented variable nobody reads misleads. The comparisons are two-directional where the files are meant to be
 * complete (compose, the probe's compose and example), and presence is required for the variables a deployment
 * cannot run sensibly without (the local example's core set, the wrangler origins that must match).
 */

const NAME = /^[A-Z][A-Z0-9_]*$/;
const sorted = (s: Iterable<string>) => [...s].sort();
const minus = (a: Iterable<string>, ...rest: Iterable<string>[]) => {
  const drop = new Set(rest.flatMap((r) => [...r]));
  return sorted([...a].filter((x) => !drop.has(x)));
};

/** Variables the app sets or reads for its own plumbing; never configured by an operator through compose. */
// SITE_ORIGIN is read only when the web app is built (the hosted build sets it for canonical links);
// PATH is the operating system's, passed on so the ping command can be found
const INTERNAL = ["API_ORIGIN", "DEPLOY_TARGET", "DEV", "PATH", "PROD", "SITE_ORIGIN", "VITEST", "WEB_DIST"];
/** Cloudflare bindings, not environment variables. */
const BINDINGS_ONLY = ["CHECK_QUEUE", "DB", "EMAIL", "HYPERDRIVE"];
/** Read from the environment but wired through compose itself (`ports`, the DATABASE_URL built from the Postgres password). */
const COMPOSE_WIRED = ["DATABASE_URL", "PORT"];
/** Probe variables that are not operator configuration for the probe container. */
// HOST and PORT choose where a plain-Node probe listens (the Docker image fixes both; the README documents them);
// VERCEL_REGION is set by the platform that runs the Vercel function, never by the operator.
const PROBE_INTERNAL = ["HOST", "PORT", "VERCEL_REGION"];
/** Read only by the probe's Vercel build script, at build time; documented in apps/probe/README.md, not passed by compose. */
const PROBE_BUILD_ONLY = ["PROBE_BUILD_REGIONS"];
/** The variables a local dev environment cannot start without; .env.example must keep documenting them. */
const LOCAL_REQUIRED = ["DATABASE_URL", "BETTER_AUTH_SECRET", "BETTER_AUTH_URL", "WEB_ORIGIN", "CRON_SECRET"];

/**
 * Every variable name one source file reads from an environment object: dot access (`process.env.X`, `env.X`,
 * `c.env.X`, `import.meta.env.X`), bracket access with a literal (`process.env["X"]`), destructuring
 * (`const { X, Y: alias } = process.env`), and the `setting("X")` / `need("X")` lookup helpers. Dynamic access
 * (`env[k]`) cannot name a variable statically; the callers that pass literals to it are the helpers above.
 */
export function envReadsInSource(src: string): string[] {
  const found = new Set<string>();
  for (const m of src.matchAll(/\b(?:process\.env|env|c\.env)\??\.([A-Z][A-Z0-9_]*)\b/g)) found.add(m[1]);
  for (const m of src.matchAll(/\b(?:process\.env|env|c\.env)(?:\?\.)?\s*\[\s*['"]([A-Z][A-Z0-9_]*)['"]\s*\]/g)) found.add(m[1]);
  for (const m of src.matchAll(/\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*(?:import\.meta\.)?(?:process\.env|env|c\.env)\b/g)) {
    for (const entry of m[1].split(",")) {
      const name = entry.trim().match(/^([A-Z][A-Z0-9_]*)\b/)?.[1];
      if (name) found.add(name);
    }
  }
  for (const m of src.matchAll(/\b(?:setting|need)\(\s*['"]([A-Z][A-Z0-9_]*)['"]\s*\)/g)) found.add(m[1]);
  return sorted(found);
}

function codeVars(): string[] {
  const found = new Set<string>();
  // the Bindings type is the contract of the API
  const env = read("apps/api/src/env.ts");
  for (const m of env.matchAll(/^\s{2}([A-Z][A-Z0-9_]*)\??:/gm)) found.add(m[1]);
  // direct reads, in the API and the web app (tests and documentation pages excluded)
  const files = [...walk("apps/api/src", (f) => /\.tsx?$/.test(f) && !f.endsWith(".test.ts") && !f.includes("/guards/")),
    ...walk("apps/web/src", (f) => /\.(tsx?|astro)$/.test(f) && !f.endsWith(".test.ts") && !f.includes("/pages/docs/")), "apps/web/astro.config.mjs"];
  for (const f of files) for (const name of envReadsInSource(read(f))) found.add(name);
  return sorted(found);
}

/** Variables the probe reads in its Node/Vercel entry points and its build script (tests excluded). */
function probeCodeVars(): string[] {
  const found = new Set<string>();
  const files = [...walk("apps/probe/src", (f) => /\.tsx?$/.test(f) && !f.endsWith(".test.ts")),
    ...walk("apps/probe/scripts", (f) => f.endsWith(".mjs"))];
  for (const f of files) for (const name of envReadsInSource(read(f))) found.add(name);
  return sorted(found);
}

/** Names written as `KEY=`, active or in a comment (also in the middle of a line), the way the example files document them. */
function exampleVars(file: string): string[] {
  return sorted(new Set([...read(file).matchAll(/\b([A-Z][A-Z0-9_]{2,})=/g)].map((m) => m[1])));
}

function composeEnvironment(file = "docker-compose.yml"): string[] {
  const yml = read(file);
  const block = yml.match(/^ {4}environment:\n((?: {6}.*\n|\s*\n)+)/m);
  if (!block) throw new Error(`${file}: no environment block for the app service`);
  return sorted([...block[1].matchAll(/^ {6}([A-Z][A-Z0-9_]*):/gm)].map((m) => m[1]));
}

/** Variables compose substitutes from `.env` (`${NAME:-default}`). */
const composeInputs = (file = "docker-compose.yml") => sorted(new Set([...read(file).matchAll(/\$\{([A-Z][A-Z0-9_]*)/g)].map((m) => m[1])));

/** The active and commented-out entries of a wrangler `vars` block: commented lines are examples, not settings. */
function wranglerVarBlock(file = "apps/api/wrangler.jsonc"): { active: Map<string, string>; commented: Set<string> } {
  const active = new Map<string, string>();
  const commented = new Set<string>();
  let inVars = false;
  for (const line of read(file).split("\n")) {
    if (!inVars) {
      if (/"vars"\s*:\s*\{/.test(line)) inVars = true;
      continue;
    }
    if (/^\s*\}/.test(line)) break;
    const trimmed = line.trim();
    const isComment = trimmed.startsWith("//");
    const m = (isComment ? trimmed.slice(2).trim() : trimmed).match(/^"([A-Z][A-Z0-9_]*)"\s*:\s*"([^"]*)"/);
    if (!m) continue;
    if (isComment) commented.add(m[1]);
    else active.set(m[1], m[2]);
  }
  if (!active.size && !commented.size) throw new Error(`${file}: no vars block found`);
  return { active, commented };
}

describe("environment variable source scanning", () => {
  it("finds dot, bracket, destructured and helper reads", () => {
    const src = [
      "const a = process.env.DOT_ONE;",
      "const b = env.DOT_TWO;",
      "const c = c.env.DOT_THREE;",
      "const d = process.env['BRACKET_ONE'];",
      'const e = env["BRACKET_TWO"];',
      "const { DESTRUCTURED_ONE, DESTRUCTURED_TWO: alias } = process.env;",
      "const { DESTRUCTURED_THREE = 'x' } = env;",
      'setting("HELPER_ONE"); need("HELPER_TWO");',
      "const dyn = env[k]; const lit = setting(someName);",
    ].join("\n");
    expect(envReadsInSource(src)).toEqual([
      "BRACKET_ONE", "BRACKET_TWO", "DESTRUCTURED_ONE", "DESTRUCTURED_THREE", "DESTRUCTURED_TWO",
      "DOT_ONE", "DOT_THREE", "DOT_TWO", "HELPER_ONE", "HELPER_TWO",
    ]);
  });
});

describe("environment variables", () => {
  const code = codeVars();
  const readByCode = minus(code, INTERNAL, BINDINGS_ONLY);

  it("finds the variables it is supposed to compare", () => {
    expect(code).toEqual(expect.arrayContaining(["BETTER_AUTH_SECRET", "PLAUSIBLE_DOMAIN", "PRODUCT_URL", "DB_POOL_MAX", "TRUST_PROXY"]));
    expect(code.every((n) => NAME.test(n))).toBe(true);
  });

  // the hosted edition reads extra variables (Cloudflare, billing, ...) that its own deployment sets, not the Docker one
  it.skipIf(existsSync(join(ROOT, "apps/api/src/cloud")))("docker-compose.yml passes every variable the code reads", () => {
    expect(minus(readByCode, composeEnvironment(), COMPOSE_WIRED)).toEqual([]);
  });

  it("docker-compose.yml passes no variable the code does not read", () => {
    expect(minus(composeEnvironment(), code)).toEqual([]);
  });

  it(".env.docker.example documents every variable compose takes from .env", () => {
    expect(minus(composeInputs(), exampleVars(".env.docker.example"))).toEqual([]);
  });

  it(".env.docker.example documents nothing compose ignores", () => {
    expect(minus(exampleVars(".env.docker.example"), composeInputs())).toEqual([]);
  });

  it(".env.example documents only variables the code reads", () => {
    expect(minus(exampleVars(".env.example"), code)).toEqual([]);
  });

  it(".env.example still documents the variables local development requires", () => {
    expect(minus(LOCAL_REQUIRED, exampleVars(".env.example"))).toEqual([]);
  });

  it.each(["apps/api/wrangler.jsonc", "apps/api/wrangler.d1.jsonc"])("%s sets only variables the code reads", (file) => {
    const { active, commented } = wranglerVarBlock(file);
    expect(minus([...active.keys()], code)).toEqual([]);
    expect(minus([...commented], code)).toEqual([]);
  });

  it.each(["apps/api/wrangler.jsonc", "apps/api/wrangler.d1.jsonc"])("%s still sets both site origins, with the same value", (file) => {
    const { active } = wranglerVarBlock(file);
    expect(active.get("BETTER_AUTH_URL"), "BETTER_AUTH_URL in the wrangler vars block").toBeTruthy();
    expect(active.get("WEB_ORIGIN"), "WEB_ORIGIN in the wrangler vars block").toBeTruthy();
    expect(active.get("WEB_ORIGIN")).toBe(active.get("BETTER_AUTH_URL"));
  });
});

describe("probe environment variables", () => {
  const probeCode = probeCodeVars();
  const probeCompose = composeEnvironment("apps/probe/docker-compose.yml");
  const probeInputs = composeInputs("apps/probe/docker-compose.yml");
  const probeExample = exampleVars("apps/probe/.env.example");
  const probeRuntime = minus(probeCode, PROBE_INTERNAL, PROBE_BUILD_ONLY);

  it("finds the probe variables it is supposed to compare", () => {
    expect(probeCode).toEqual(expect.arrayContaining([
      "PROBE_SECRET", "PROBE_REGION", "PROBE_BUILD_REGIONS", "HOST", "PORT", "CHECK_USER_AGENT",
      "CHECK_SIGNING_KEY", "CHECK_SIGNATURE_AGENT", "ALLOW_PRIVATE_TARGETS", "OUTBOUND_PROXY",
      "OPENUPTIME_URL", "PROBE_TOKEN", "PROBE_ALLOWED_TARGETS", "PROBE_CONCURRENCY",
    ]));
    expect(probeCode.every((n) => NAME.test(n))).toBe(true);
  });

  it("apps/probe/docker-compose.yml passes every runtime variable the probe reads", () => {
    expect(minus(probeRuntime, probeCompose)).toEqual([]);
  });

  it("apps/probe/docker-compose.yml passes no variable the probe does not read", () => {
    expect(minus(probeCompose, probeCode)).toEqual([]);
  });

  it("apps/probe/.env.example documents every variable its compose takes from .env", () => {
    expect(minus(probeInputs, probeExample)).toEqual([]);
  });

  it("apps/probe/.env.example documents nothing its compose ignores", () => {
    expect(minus(probeExample, probeInputs)).toEqual([]);
  });

  it("documents the build-only and listen variables where a Node/Vercel operator looks", () => {
    const readme = read("apps/probe/README.md");
    for (const name of [...PROBE_BUILD_ONLY, ...PROBE_INTERNAL.filter((n) => n !== "VERCEL_REGION")]) {
      expect(readme, `apps/probe/README.md must mention ${name}`).toContain(name);
    }
  });
});

describe("SELFCHECK_URLS", () => {
  it("compose does not default it to anything but the code's reference URLs", () => {
    const codeDefaults = [...read("packages/kit/src/selfcheck.ts").match(/REFERENCE_URLS = \[([\s\S]*?)\]/)![1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(codeDefaults.length).toBeGreaterThan(0);
    const line = read("docker-compose.yml").match(/^\s*SELFCHECK_URLS:\s*(.+)$/m)?.[1];
    if (!line) return; // not passed on at all: the code default applies
    const dflt = line.match(/^\$\{SELFCHECK_URLS(?::?-)([^}]*)\}$/)?.[1];
    expect(dflt, "compose must pass SELFCHECK_URLS through as ${SELFCHECK_URLS-default}").toBeDefined();
    expect(dflt!.split(",").filter(Boolean)).toEqual(codeDefaults);
  });
  it("the example files leave it commented out", () => {
    for (const f of [".env.example", ".env.docker.example"]) expect(read(f), f).not.toMatch(/^SELFCHECK_URLS=/m);
  });
});
