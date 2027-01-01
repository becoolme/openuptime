import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ROOT, read, walk } from "./helpers";
import { join } from "node:path";

/**
 * `main` is the community edition. The hosted edition lives on the `cloud` branch, which merges `main`, never the other
 * way round. These checks stop hosted-only code from leaking into `main` (and so into the open-source Docker image).
 *
 * Hosted-only paths are caught two ways: the explicit list below, and the hosted naming pattern, so renaming a hosted
 * file to another hosted-shaped name (another `*.cloud.*` entry, a `cloud/` or `edge/` directory anywhere) is still
 * caught. Governance for the list: keep it sorted, and a listed path that does not match the naming pattern needs a
 * reason in `CLOUD_ONLY_PATH_REASONS` — the test below fails until one is written, so extending the list is a
 * deliberate, reviewed act rather than a silent addition.
 */

/** Paths that exist only on the hosted branch, sorted. */
const CLOUD_ONLY_PATHS = [
  "apps/api/src/cloud",
  "apps/api/src/worker.cloud.ts",
  "apps/api/wrangler.cloud.jsonc",
  "apps/web/edge",
  "apps/web/wrangler.edge.jsonc",
];

/** Why a listed hosted-only path does not match the hosted naming pattern. Entries here are the governed exceptions. */
const CLOUD_ONLY_PATH_REASONS: Record<string, string> = {};

/** Hosted-shaped names anywhere in the tree: a `cloud`/`edge` path segment, a `*.cloud.*` file, or a hosted wrangler config. */
const HOSTED_PATH_PATTERN = /(^|\/)(cloud|edge)(\/|$|\.)|(^|\/)[^/]*\.cloud\.[^/]+$|wrangler\.(cloud|edge)\./;

/** True when `path` is hosted-only: listed, under a listed directory, or matching the hosted naming pattern. */
export const isHostedOnlyPath = (path: string) =>
  CLOUD_ONLY_PATHS.some((p) => path === p || path.startsWith(`${p}/`)) || HOSTED_PATH_PATTERN.test(path);

/** The one hosted-named module `main` may import: the cloud changelog list, empty here and filled on the hosted branch. */
const ALLOWED = /(^|\/)changelog-cloud$/;

const SOURCE = /\.(tsx?|mjs|astro)$/;
/** Import specifiers in single, double or backtick quotes (a template-literal dynamic import is still an import). */
export const specifiers = (src: string) =>
  [...src.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["'`]([^"'`]+)["'`]/gm)].map((m) => m[1]);
export const hostedSpecifier = /(^|\/)(cloud|edge)(\/|$|\.)|worker\.cloud|wrangler\.(cloud|edge)|changelog-cloud/;

/**
 * The hosted branch merges `main` and legitimately holds the hosted files, so these checks only apply on `main` and its
 * pull requests. Locally, a branch is hosted when its name starts with `cloud`, it tracks a cloud remote or branch, or
 * its history contains a cloud ref. A nested name such as `feature/cloudflare-timeouts` is not cloud, and neither is a
 * Community branch that accidentally adds a hosted file, so those are still checked. `OPENUPTIME_HOSTED=1` opts out.
 */
const cloudName = /^cloud($|[-/])/;
/** A local branch name is hosted when it starts with cloud; feature/cloud-sync is not. */
const hostedBranch = (branch: string) => cloudName.test(branch);
/** A remote ref is hosted when its remote or its branch starts with cloud. */
const hostedRef = (ref: string) => {
  const slash = ref.indexOf("/");
  if (slash < 0) return hostedBranch(ref);
  return cloudName.test(ref.slice(0, slash)) || cloudName.test(ref.slice(slash + 1));
};
export const isHostedCheckout = (branch: string, upstream: string, descendsFromHosted: boolean) =>
  !/^(main|master)$/.test(branch) && (hostedBranch(branch) || hostedRef(upstream) || descendsFromHosted);

/** In CI: the base decides for a pull request; a pushed branch is judged by its name and history, as it is locally. */
const baseBranch = () => process.env.GITHUB_BASE_REF || "";
const localRef = (args: string[]) => {
  try {
    return execFileSync("git", ["rev-parse", "--abbrev-ref", "--symbolic-full-name", ...args], { cwd: ROOT, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    return "";
  }
};
const refsOf = (namespace: string) => {
  try {
    return execFileSync("git", ["for-each-ref", "--format=%(refname:short)", namespace], { cwd: ROOT, stdio: ["ignore", "pipe", "ignore"] })
      .toString().split("\n").map((r) => r.trim()).filter(Boolean);
  } catch {
    return [];
  }
};
const hostedRefs = () => [...refsOf("refs/heads").filter(hostedBranch), ...refsOf("refs/remotes").filter(hostedRef)];
/**
 * A branch cut from `cloud` has the hosted files in its history, whatever its own name looks like. Compare HEAD with each
 * cloud ref at their merge base, so the exemption survives cloud moving on, while a Community branch that merely adds a
 * hosted file (including one cloud later merged from main) is still checked.
 */
const descendsFromHosted = () => hostedRefs().some((ref) => {
  let base = "";
  try {
    base = execFileSync("git", ["merge-base", ref, "HEAD"], { cwd: ROOT, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    return false;
  }
  return base !== "" && CLOUD_ONLY_PATHS.some((path) => {
    try {
      execFileSync("git", ["cat-file", "-e", `${base}:${path}`], { cwd: ROOT, stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  });
});
const hosted = process.env.OPENUPTIME_HOSTED === "1"
  || (baseBranch() ? hostedBranch(baseBranch()) : isHostedCheckout(process.env.GITHUB_REF_NAME || localRef(["HEAD"]), localRef(["@{upstream}"]), descendsFromHosted()));

describe("hosted checkout detection", () => {
  it("treats a cloud branch, a branch tracking one, or a branch descending from one as hosted", () => {
    expect(isHostedCheckout("cloud", "", false)).toBe(true);
    expect(isHostedCheckout("cloud-private/traditional-chinese", "", false)).toBe(true);
    expect(isHostedCheckout("traditional-chinese", "cloud-private/traditional-chinese", false)).toBe(true);
    expect(isHostedCheckout("traditional-chinese", "origin/traditional-chinese", true)).toBe(true);
  });

  it("still checks a community branch, including cloud-like nested names", () => {
    expect(isHostedCheckout("fix-webhooks", "origin/fix-webhooks", false)).toBe(false);
    expect(isHostedCheckout("feature/cloudflare-timeouts", "origin/feature/cloudflare-timeouts", false)).toBe(false);
    expect(isHostedCheckout("feature/cloud-sync", "origin/feature/cloud-sync", false)).toBe(false);
    expect(isHostedCheckout("main", "origin/main", false)).toBe(false);
    expect(isHostedCheckout("main", "", true)).toBe(false);
    expect(isHostedCheckout("master", "origin/master", true)).toBe(false);
    expect(isHostedCheckout("fix-webhooks", "origin/cloud", false)).toBe(true);
  });
});

describe("hosted path and import detection", () => {
  it("flags hosted files under a renamed hosted-shaped path", () => {
    expect(isHostedOnlyPath("apps/api/src/cloud/billing.ts")).toBe(true);
    expect(isHostedOnlyPath("apps/api/src/edge/worker.ts")).toBe(true);
    expect(isHostedOnlyPath("apps/api/src/worker.cloud.ts")).toBe(true);
    // a renamed entry point keeps the hosted shape even when it is not on the list
    expect(isHostedOnlyPath("apps/api/src/hosted.cloud.ts")).toBe(true);
    expect(isHostedOnlyPath("apps/new/wrangler.edge.jsonc")).toBe(true);
    expect(isHostedOnlyPath("apps/api/src/cloud")).toBe(true);
    expect(isHostedOnlyPath("apps/web/wrangler.cloud.jsonc")).toBe(true);
  });

  it("does not flag community paths that merely mention cloud or edge", () => {
    expect(isHostedOnlyPath("apps/web/src/lib/changelog-cloud.ts")).toBe(false);
    expect(isHostedOnlyPath("apps/web/src/lib/scroll-edges.ts")).toBe(false);
    expect(isHostedOnlyPath("apps/api/src/cloudflare-timeouts.ts")).toBe(false);
    expect(isHostedOnlyPath("apps/api/src/routes/monitors.ts")).toBe(false);
    expect(isHostedOnlyPath("Dockerfile")).toBe(false);
  });

  it("extracts backtick dynamic imports as well as quoted ones", () => {
    expect(specifiers("import x from './cloud/x';")).toEqual(["./cloud/x"]);
    expect(specifiers('const m = await import(`./cloud/billing.js`);')).toEqual(["./cloud/billing.js"]);
    expect(specifiers("const m = await import(`../edge/${name}.js`);")).toEqual(["../edge/${name}.js"]);
    expect(specifiers('import(`./worker.cloud.ts`)')).toEqual(["./worker.cloud.ts"]);
    expect(hostedSpecifier.test("./cloud/billing.js")).toBe(true);
    expect(hostedSpecifier.test("./edge.js")).toBe(true);
    expect(hostedSpecifier.test("./cloudflare-tools.js")).toBe(false);
  });

  it("keeps the hosted-only path list sorted, unique, and governed", () => {
    expect(CLOUD_ONLY_PATHS).toEqual([...CLOUD_ONLY_PATHS].sort());
    expect(new Set(CLOUD_ONLY_PATHS).size).toBe(CLOUD_ONLY_PATHS.length);
    // every listed path is either hosted-shaped or carries a recorded reason: extending the list must say why
    const ungoverned = CLOUD_ONLY_PATHS.filter((p) => !HOSTED_PATH_PATTERN.test(p) && !CLOUD_ONLY_PATH_REASONS[p]?.trim());
    expect(ungoverned).toEqual([]);
    expect(Object.keys(CLOUD_ONLY_PATH_REASONS).filter((p) => !CLOUD_ONLY_PATHS.includes(p))).toEqual([]);
  });
});

describe.skipIf(hosted)("community build", () => {
  it("has no hosted-only files", () => {
    expect(CLOUD_ONLY_PATHS.filter((p) => existsSync(join(ROOT, p)))).toEqual([]);
    const dirs = ["apps", "packages", "scripts", "docs", "examples", "skills", ".github"];
    const files = [
      ...dirs.flatMap((d) => walk(d)),
      ...readdirSync(ROOT).filter((name) => statSync(join(ROOT, name)).isFile()),
    ];
    expect(files.filter(isHostedOnlyPath)).toEqual([]);
  });

  it("imports nothing from hosted-only paths", () => {
    const files = [
      ...walk("apps", (f) => SOURCE.test(f) && !f.endsWith(".test.ts")),
      ...walk("packages", (f) => SOURCE.test(f) && !f.endsWith(".test.ts")),
      ...walk("scripts"),
    ].filter((f) => !f.includes("/guards/"));
    const offenders: string[] = [];
    for (const f of files) {
      for (const spec of specifiers(read(f))) {
        if (!hostedSpecifier.test(spec)) continue;
        if (!ALLOWED.test(spec)) offenders.push(`${f} imports ${spec}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("keeps the hosted changelog list empty", () => {
    expect(read("apps/web/src/lib/changelog-cloud.ts")).toMatch(/CLOUD_ENTRIES: ChangelogEntry\[\] = \[\];/);
  });

  it("keeps the edition seam on the community edition by default", () => {
    expect(read("apps/api/src/server.ts")).toMatch(/const edition: Edition = community;/);
    expect(read("apps/api/src/worker.ts")).toMatch(/edition: Edition = community/);
  });

  it("runs the edition's migrations at Node startup", () => {
    const server = read("apps/api/src/server.ts");
    expect(server).toMatch(/await edition\.migrate\?\.\(database\)/);
    // the edition's tables must exist before the server starts listening
    expect(server.indexOf("edition.migrate?.(database)")).toBeLessThan(server.indexOf("server.listen"));
  });

  it("builds the Docker image from the node entry point only", () => {
    const dockerfile = read("Dockerfile");
    expect(dockerfile).not.toMatch(/\bcloud\b|worker\.cloud|wrangler|web\/edge/i);
    expect(read("apps/api/package.json")).toMatch(/"build:node": "esbuild src\/server\.ts /);
  });
});
