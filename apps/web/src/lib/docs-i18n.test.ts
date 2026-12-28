import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { promisify } from "node:util";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Docs pages under src/pages/docs carry the English and Chinese versions as two blocks in one file,
// each hidden by CSS when the other language is showing. Nothing checks that the blocks stay in step,
// so a section added to one side only used to ship with the other language silently missing it
// (or, worse, the Chinese paragraphs sitting inside the English block).

const docsDir = fileURLToPath(new URL("../pages/docs/", import.meta.url));
const pagesDir = fileURLToPath(new URL("../pages/", import.meta.url));
const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const docsFiles = (function walk(dir: string, prefix = ""): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? walk(join(dir, entry.name), `${prefix}${entry.name}/`) : entry.name.endsWith(".astro") ? [`${prefix}${entry.name}`] : [],
  );
})(docsDir).sort();

/** The inside of the first `<div lang="…">` block, up to its matching close (divs nest). */
function langBlock(text: string, lang: string): string | null {
  const marker = `<div lang="${lang}">`;
  const at = text.indexOf(marker);
  if (at < 0) return null;
  const open = text.indexOf(">", at) + 1;
  let depth = 1;
  let i = open;
  while (depth > 0) {
    const m = /<div\b|<\/div>/.exec(text.slice(i));
    if (!m) return null;
    i += m.index;
    if (m[0] === "</div>") {
      depth -= 1;
      i += m[0].length;
      if (depth === 0) return text.slice(open, i - m[0].length);
    } else {
      depth += 1;
      i += m[0].length;
    }
  }
  return null;
}

const count = (text: string, tag: string) => (text.match(new RegExp(`<${tag}[\\s>]`, "g")) ?? []).length;
const BLOCK_TAGS = ["h1", "h2", "h3", "p", "li", "pre", "table", "tr", "ul", "ol"];
const headingIds = (text: string) => [...text.matchAll(/<h[123]\b[^>]*\bid="([^"]+)"/g)].map((m) => m[1]);
const CJK = /[一-鿿]/;

describe("docs pages in both languages", () => {
  it("have the same block structure and heading ids in English and Chinese", () => {
    for (const file of docsFiles) {
      const text = readFileSync(join(docsDir, file), "utf8");
      const en = langBlock(text, "en");
      const zh = langBlock(text, "zh-CN");
      expect(en, file).not.toBeNull();
      expect(zh, file).not.toBeNull();
      for (const tag of BLOCK_TAGS) expect(count(zh!, tag), `${file}: <${tag}>`).toBe(count(en!, tag));
      const zhIds = headingIds(zh!).map((id) => (id.endsWith("-zh") ? id.slice(0, -3) : id));
      expect(zhIds, `${file}: heading ids`).toEqual(headingIds(en!));
    }
  });
  it("has no Chinese prose inside the English block", () => {
    for (const file of docsFiles) {
      const en = langBlock(readFileSync(join(docsDir, file), "utf8"), "en")!;
      // code samples may legitimately quote either language; the prose around them may not
      const prose = en.replace(/<pre[\s\S]*?<\/pre>/g, "");
      expect(CJK.test(prose), file).toBe(false);
    }
  });
  it("pairs every lang=\"en\" block with a lang=\"zh-CN\" block", () => {
    for (const file of docsFiles) {
      const text = readFileSync(join(docsDir, file), "utf8");
      const en = (text.match(/lang="en"/g) ?? []).length;
      const zh = (text.match(/lang="zh-CN"/g) ?? []).length;
      expect(zh, file).toBe(en);
    }
  });
});

describe("docs freshness dates", () => {
  const pageFiles = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? pageFiles(join(dir, e.name)) : e.name.endsWith(".astro") ? [join(dir, e.name)] : [],
    );
  const updatedPages = pageFiles(pagesDir)
    .map((file) => ({ file, updated: readFileSync(file, "utf8").match(/updated="(\d{4}-\d{2}-\d{2})"/)?.[1] }))
    .filter((x): x is { file: string; updated: string } => !!x.updated);

  it("are real calendar dates", () => {
    for (const { file, updated } of updatedPages) {
      const date = new Date(`${updated}T00:00:00Z`);
      expect(Number.isNaN(date.getTime()) && updated, file).toBeFalsy();
      expect(date.toISOString().slice(0, 10), file).toBe(updated);
    }
  });

  it("are not older than the last change to the page itself", async () => {
    // The git history is the only record of when a page last changed, so this guard needs a full
    // clone; the CI job that runs these tests fetches one (fetch-depth: 0). Without git (or in a
    // shallow checkout) it skips instead of guessing.
    const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
    const run = promisify(execFile);
    const git = async (args: string[]): Promise<string | null> => {
      try {
        return (await run("git", ["-C", repoRoot, ...args], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 })).stdout;
      } catch {
        return null;
      }
    };
    if ((await git(["rev-parse", "--is-shallow-repository"]))?.trim() !== "false") return;
    const day = (iso: string, delta: number) => {
      const d = new Date(`${iso}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + delta);
      return d.toISOString().slice(0, 10);
    };
    await Promise.all(
      updatedPages.map(async ({ file, updated }) => {
        const rel = relative(repoRoot, file);
        const log = await git(["log", "--format=%H|%as", "-40", "--", rel]);
        if (!log) return;
        for (const line of log.split("\n")) {
          const [hash, authorDate] = line.split("|");
          if (!hash) continue;
          const diff = (await git(["show", "--format=", "--unified=0", hash, "--", rel])) ?? "";
          const changed = diff
            .split("\n")
            .filter((l) => /^[+-]/.test(l) && !/^[+-]{3}/.test(l) && !l.includes("updated="));
          // a commit that only moves the date itself is not a content change; an empty diff is a merge
          if (!changed.some((l) => l.trim().length > 1)) continue;
          expect(updated >= day(authorDate, -1), `${rel}: updated ${updated} predates its last change on ${authorDate}`).toBe(true);
          break;
        }
      }),
    );
  }, 120_000);
});

describe("docs page metadata", () => {
  it("Doc pages carry canonical, hreflang and og:image, and SeoShell does not duplicate them", () => {
    const doc = read("../layouts/Doc.astro");
    expect(doc).toContain('rel="canonical"');
    expect(doc).toContain('hreflang="en"');
    expect(doc).toContain('hreflang="zh-Hans"');
    expect(doc).toContain('property="og:image"');
    expect(read("../components/SeoShell.astro")).not.toContain('rel="canonical"');
  });
});
