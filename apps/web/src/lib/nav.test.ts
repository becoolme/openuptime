import { describe, expect, it } from "vitest";
import { monitorTemplateSearch } from "./nav";

describe("monitorTemplateSearch", () => {
  it("keeps a template and its non-secret inputs while switching project", () => {
    const search = "?template=mcp-server-discovery&input.serverUrl=https%3A%2F%2Fmcp.example.com%2Fmcp&input.serviceName=Agent+tools&input.requiredTools=lookup%0Astatus";
    expect(monitorTemplateSearch(search)).toBe(search);
  });

  it("drops unrelated query parameters and fragments are not part of search", () => {
    expect(monitorTemplateSearch("?template=ollama-version&tab=down&input.baseUrl=http%3A%2F%2F127.0.0.1%3A11434&utm=x")).toBe("?template=ollama-version&input.baseUrl=http%3A%2F%2F127.0.0.1%3A11434");
  });

  it("returns no query when there is no valid template link", () => {
    expect(monitorTemplateSearch("?tab=down")).toBe("");
    expect(monitorTemplateSearch("")).toBe("");
    expect(monitorTemplateSearch("?template=Not%20Valid&input.accessToken=fixture")).toBe("");
    expect(monitorTemplateSearch("?input.accessToken=fixture")).toBe("");
  });
});
