import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { parsePath } from "../../../api/src/json-assert";
import { assertionForPick, finishHttpPreview, HttpResponsePicker, httpPreviewKey, jsonPathFor, visibleHttpPreview, type HttpPreviewInput } from "./HttpPreview";

const input: HttpPreviewInput = {
  target: "https://example.com/api", headers: { "x-one": "1" }, region: "auto", timeoutMs: 10000,
  expectedStatus: 200, acceptedStatuses: null, expectedLocation: null, keyword: null, keywordMode: "contains", jsonAssertions: [],
};

function roundTrip(steps: (string | number)[]) {
  const path = jsonPathFor(steps);
  expect(path).not.toBeNull();
  expect(parsePath(path!)).toEqual(steps);
}

describe("HTTP response preview helpers", () => {
  it("writes paths the checker reads back", () => {
    roundTrip([]);
    roundTrip(["data", "items", 0, "status"]);
    roundTrip(["weird.key", "space key", ""]);
    roundTrip(["quote\"single'"]);
    roundTrip(["bad\"]key"]);
    expect(jsonPathFor(["both\"]and']key"])).toBeNull();
  });

  it("keeps the type of false, zero and null when making an assertion", () => {
    expect(assertionForPick("$.ok", false)).toEqual({ path: "$.ok", op: "equals", value: "false", type: "boolean" });
    expect(assertionForPick("$.count", 0)).toEqual({ path: "$.count", op: "equals", value: "0", type: "number" });
    expect(assertionForPick("$.deleted", null)).toEqual({ path: "$.deleted", op: "equals", value: "null", type: "null" });
  });

  it("does not write oversized object values into an equality assertion", () => {
    const rule = assertionForPick("$.text", "x".repeat(501));
    expect(rule).toEqual({ path: "$.text", op: "exists", value: "" });
  });

  it("hides a result when the request inputs change", () => {
    const first = httpPreviewKey(input);
    const changed = httpPreviewKey({ ...input, target: "https://example.com/other" });
    expect(first).not.toBe(changed);
    const done = finishHttpPreview({ key: first, request: 1 }, 1, first, "answer")!;
    expect(visibleHttpPreview(done, first)).toBe("answer");
    expect(visibleHttpPreview(done, changed)).toBeNull();
  });

  it("ignores an older response after a newer request starts", () => {
    const key = httpPreviewKey(input);
    const pending = { key, request: 2 };
    expect(finishHttpPreview(pending, 1, key, "old")).toBe(pending);
    expect(finishHttpPreview(pending, 2, key, "new")?.result?.value).toBe("new");
  });

  it("ignores header order in the request key", () => {
    const a = httpPreviewKey({ ...input, headers: { a: "1", b: "2" } });
    const b = httpPreviewKey({ ...input, headers: { b: "2", a: "1" } });
    expect(a).toBe(b);
  });

  it("explains invalid, empty and truncated bodies instead of offering unsafe picks", () => {
    const render = (body: string, truncated = false) => renderToStaticMarkup(createElement(HttpResponsePicker, { body, truncated, onAssert() {}, onWatch() {} }));
    expect(render("not json")).toContain("The response is not valid JSON, so fields cannot be picked.");
    expect(render("")).toContain("The response body is empty.");
    expect(render('{"ok":true', true)).toContain("The response is truncated, so JSON fields cannot be picked safely.");
  });

  it("renders nested JSON but refuses redacted values", () => {
    const html = renderToStaticMarkup(createElement(HttpResponsePicker, {
      body: JSON.stringify({ data: { items: [{ status: "ok", token: "[redacted]" }] } }), truncated: false, onAssert() {}, onWatch() {},
    }));
    expect(html).toContain("$.data.items[0].status");
    expect(html).toContain("Redacted values cannot be picked");
  });
});
