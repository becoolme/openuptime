import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ROOT, read, walk } from "./helpers";

/**
 * Delivery pipeline invariants: the release images are exercised, JavaScript is linted, and the external inputs CI
 * executes or runs on are immutable. These are file checks because the workflow itself only runs after it is pushed.
 */

const workflows = walk(".github/workflows", (f) => /\.ya?ml$/.test(f));
const containers = ["Dockerfile", "apps/probe/Dockerfile", "docker-compose.yml", "docker-compose.smoke.yml", "apps/probe/docker-compose.yml", ...workflows];
const digestPinnedImage = /^[a-z0-9][a-z0-9._/-]*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?@sha256:[0-9a-f]{64}$/;

const linesMatching = (file: string, re: RegExp) =>
  read(file).split("\n").flatMap((line, i) => {
    const m = re.exec(line.trim());
    return m ? [`${file}:${i + 1} ${m[1]}`] : [];
  });

describe("supply-chain pinning", () => {
  it("pins every GitHub action to a full commit SHA", () => {
    const unpinned = workflows.flatMap((file) =>
      linesMatching(file, /^(?:- )?uses:\s*([^\s#]+)/).filter((ref) => !/@[0-9a-f]{40}$/.test(ref.split(" ").at(-1)!)));
    expect(unpinned).toEqual([]);
  });

  it("digest-pins every external container image", () => {
    const refs = containers.flatMap((file) => [
      ...linesMatching(file, /^FROM\s+(?:--platform=\S+\s+)?(\S+)/),
      ...linesMatching(file, /^# syntax=(\S+)/),
      ...linesMatching(file, /^image:\s*["']?([^\s"']+)/),
    ]);
    const unpinned = refs.filter((ref) => {
      const image = ref.split(" ").at(-1)!;
      // The smoke compose file deliberately runs the two images built earlier in the same job.
      if (["openuptime:ci", "openuptime-probe:ci"].includes(image)) return false;
      // Compose entries whose image comes from the operator's environment are not fixed here at all.
      if (image.startsWith("${")) return false;
      return !digestPinnedImage.test(image);
    });
    expect(unpinned).toEqual([]);
  });
});

describe("delivery verification", () => {
  it("runs lint in CI with warnings denied", () => {
    expect(JSON.parse(read("package.json")).scripts.lint).toBe("oxlint --deny-warnings");
    expect(read(".github/workflows/ci.yml")).toMatch(/^\s+- run: pnpm lint$/m);
  });

  it("runs CI for pushes beyond the default branch", () => {
    const trigger = read(".github/workflows/ci.yml").match(/^on:\n([\s\S]*?)\npermissions:/m)?.[1] ?? "";
    expect(trigger).toMatch(/^\s+push:\s*$/m);
    expect(trigger).not.toMatch(/branches:\s*\[main\]/);
  });

  it("boots both built images in compose and runs a signed probe check", () => {
    const ci = read(".github/workflows/ci.yml");
    expect(ci).toMatch(/^\s+smoke:\s*$/m);
    expect(ci).toContain("docker compose -f docker-compose.smoke.yml up -d --wait");
    expect(ci).toContain("node scripts/smoke-compose.mjs");
    const compose = read("docker-compose.smoke.yml");
    expect(compose).toContain("image: openuptime:ci");
    expect(compose).toContain("image: openuptime-probe:ci");
    const smoke = read("scripts/smoke-compose.mjs");
    expect(smoke).toContain("x-ou-signature");
    expect(smoke).toContain("http://openuptime:8080/health");
  });

  it("publishes images with SBOM and provenance attestations", () => {
    const docker = read(".github/workflows/docker.yml");
    expect(docker.match(/^\s+sbom: true$/gm)).toHaveLength(2);
    expect(docker.match(/^\s+provenance: true$/gm)).toHaveLength(2);
  });

  it("keeps Dependabot enabled for actions, packages and container images", () => {
    expect(existsSync(join(ROOT, ".github/dependabot.yml"))).toBe(true);
    const dependabot = read(".github/dependabot.yml");
    for (const ecosystem of ["github-actions", "npm", "docker", "docker-compose", "gomod"]) {
      expect(dependabot).toContain(`package-ecosystem: ${ecosystem}`);
    }
  });
});
