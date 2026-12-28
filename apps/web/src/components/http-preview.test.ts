// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { jsonAssertionProblem, jsonAssertionSchema, parsePath } from "../../../api/src/json-assert";
import { assertionForPick, finishHttpPreview, HttpResponsePicker, httpPreviewKey, httpRulesKey, jsonPathFor, visibleHttpPreview, type HttpPreviewInput } from "./HttpPreview";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const input: HttpPreviewInput = {
  target: "https://example.com/api", headers: { "x-one": "1" }, region: "auto", timeoutMs: 10000,
  expectedStatus: 200, acceptedStatuses: null, expectedLocation: null, keyword: null, keywordMode: "contains", jsonAssertions: [],
};

function roundTrip(steps: (string | number)[]) {
  const path = jsonPathFor(steps);
  expect(path).not.toBeNull();
  expect(parsePath(jsonAssertionSchema.parse({ path: path!, op: "exists" }).path)).toEqual(steps);
}

describe("HTTP response preview helpers", () => {
  it("writes paths the checker reads back", () => {
    roundTrip([]);
    roundTrip(["data", "items", 0, "status"]);
    roundTrip(["weird.key", "space key", ""]);
    roundTrip(["ends with space "]);
    roundTrip(["quote\"single'"]);
    roundTrip(["bad\"]key"]);
    expect(jsonPathFor(["both\"]and']key"])).toBeNull();
  });

  it("keeps the type of false, zero and null when making an assertion", () => {
    expect(assertionForPick("$.ok", false)).toEqual({ path: "$.ok", op: "equals", value: "false", type: "boolean" });
    expect(assertionForPick("$.count", 0)).toEqual({ path: "$.count", op: "equals", value: "0", type: "number" });
    expect(assertionForPick("$.deleted", null)).toEqual({ path: "$.deleted", op: "equals", value: "null", type: "null" });
  });

  it("makes object and array equality rules the checker can evaluate", () => {
    const body = JSON.stringify({ data: { nested: { a: 1 }, list: ["x", 2] } });
    const objectRule = assertionForPick("$.data.nested", { a: 1 });
    const arrayRule = assertionForPick("$.data.list", ["x", 2]);
    expect(objectRule).toEqual({ path: "$.data.nested", op: "equals", value: '{"a":1}' });
    expect(arrayRule).toEqual({ path: "$.data.list", op: "equals", value: '["x",2]' });
    expect(jsonAssertionProblem(body, [objectRule, arrayRule])).toBeNull();
  });

  it("does not write oversized object values into an equality assertion", () => {
    const rule = assertionForPick("$.data", { text: "x".repeat(501) });
    expect(rule).toEqual({ path: "$.data", op: "exists", value: "" });
  });

  it("hides a result when the target, headers or region change", () => {
    const first = httpPreviewKey(input);
    for (const changed of [
      httpPreviewKey({ ...input, target: "https://example.com/other" }),
      httpPreviewKey({ ...input, headers: { "x-one": "2" } }),
      httpPreviewKey({ ...input, region: "eu-central" }),
    ]) {
      expect(first).not.toBe(changed);
      const done = finishHttpPreview({ key: first, request: 1 }, 1, first, "answer")!;
      expect(visibleHttpPreview(done, first)).toBe("answer");
      expect(visibleHttpPreview(done, changed)).toBeNull();
    }
  });

  it("keeps the response when only the rules change, but not its verdict", () => {
    const ruled = { ...input, jsonAssertions: [{ path: "$.ok", op: "equals" as const, value: "true" }] };
    expect(httpPreviewKey(ruled)).toBe(httpPreviewKey(input));
    expect(httpRulesKey(ruled)).not.toBe(httpRulesKey(input));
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
    const render = (body: string, truncated = false) => renderToStaticMarkup(createElement(HttpResponsePicker, { body, truncated, onAssert: () => "", onWatch: () => "" }));
    expect(render("not json")).toContain("The response is not valid JSON, so fields cannot be picked.");
    expect(render("")).toContain("The response body is empty.");
    expect(render('{"ok":true', true)).toContain("The response is truncated, so JSON fields cannot be picked safely.");
  });

  it("renders nested JSON but refuses redacted values", () => {
    const html = renderToStaticMarkup(createElement(HttpResponsePicker, {
      body: JSON.stringify({ data: { items: [{ status: "ok", token: "[redacted]" }] } }), truncated: false, onAssert: () => "", onWatch: () => "",
    }));
    expect(html).toContain("$.data.items[0].status");
    expect(html).toContain("Redacted values cannot be picked");
  });

  it("refuses a path too long for an assertion or change field", () => {
    const longKey = "long key ".repeat(30);
    const html = renderToStaticMarkup(createElement(HttpResponsePicker, {
      body: JSON.stringify({ [longKey]: "ok", status: "ok" }), truncated: false, onAssert: () => "", onWatch: () => "",
    }));
    expect(html.match(/Pick JSON value/g)).toHaveLength(2);
    expect(html).toContain("This key cannot be written as a JSON path");
  });

  it("refuses values below a redacted key because their real path is unknown", () => {
    const html = renderToStaticMarkup(createElement(HttpResponsePicker, {
      body: JSON.stringify({ "[redacted]": { status: "ok" }, status: "ok" }), truncated: false, onAssert: () => "", onWatch: () => "",
    }));
    expect(html.match(/Pick JSON value/g)).toHaveLength(2);
    expect(html).toContain("Pick JSON value $.status");
  });

  it("refuses an ancestor object when a deep descendant is redacted", () => {
    let nested: unknown = { token: "[redacted]" };
    for (let i = 0; i < 10; i++) nested = { child: nested };
    const html = renderToStaticMarkup(createElement(HttpResponsePicker, {
      body: JSON.stringify({ root: nested, status: "ok" }), truncated: false, onAssert: () => "", onWatch: () => "",
    }));
    expect(html).not.toContain("Pick JSON value $.root");
    expect(html).toContain("Pick JSON value $.status");
  });

  it("selects a nested array item and sends it to the assertion and change actions", async () => {
    const onAssert = vi.fn(() => "assertion added");
    const onWatch = vi.fn(() => "already watched");
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const click = async (el: Element) => act(async () => {
      el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    const buttonText = (text: string) => Array.from(host.querySelectorAll("button")).find((button) => button.textContent === text);
    const pick = () => Array.from(host.querySelectorAll("button")).find((button) => button.getAttribute("aria-label") === "Pick JSON value $.data.items[0].status");
    try {
      await act(async () => root.render(createElement(HttpResponsePicker, {
        body: JSON.stringify({ data: { items: [{ status: "ok", token: "[redacted]" }] } }), truncated: false, onAssert, onWatch,
      })));
      expect(pick()).toBeTruthy();
      await click(pick()!);
      expect(host.textContent).toContain("$.data.items[0].status");
      await click(buttonText("Assert")!);
      expect(onAssert).toHaveBeenCalledWith({ path: "$.data.items[0].status", value: "ok" });
      expect(host.querySelector("[role=status]")!.textContent).toBe("assertion added");

      await click(pick()!);
      await click(buttonText("Notify on change")!);
      expect(onWatch).toHaveBeenCalledWith({ path: "$.data.items[0].status", value: "ok" });
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
