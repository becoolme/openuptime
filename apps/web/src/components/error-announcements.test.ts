import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const dir = fileURLToPath(new URL(".", import.meta.url));

/** Error text must be announced instead of appearing only visually. */
describe("error announcements", () => {
  it("gives every direct err paragraph an alert role", () => {
    const missing: string[] = [];
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".tsx"))) {
      const lines = readFileSync(`${dir}/${file}`, "utf8").split("\n");
      lines.forEach((line, i) => {
        if (line.includes('<p className="err"') && !line.includes("role=")) missing.push(`${file}:${i + 1}`);
      });
    }
    expect(missing).toEqual([]);
  });
});
