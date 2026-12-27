import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import axe from "axe-core";
import Modal from "./Modal";
import Select from "./Select";
import Toggle from "./Toggle";
import { useConfirm } from "./Confirm";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  // jsdom has no layout; treat rendered controls as visible so the focus trap can enumerate them
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (this: HTMLElement) {
    return this.isConnected ? [{ width: 10, height: 10 }] as unknown as DOMRectList : [] as unknown as DOMRectList;
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

async function render(node: React.ReactNode) {
  await act(async () => root.render(node));
}
async function press(el: Element | Document, key: string, init: KeyboardEventInit = {}) {
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  });
}
async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}


async function axeCheck() {
  const result = await axe.run(host, {
    rules: {
      // snippets have no page landmarks and jsdom has no real layout or colour resolution;
      // contrast is covered directly by theme.test.ts
      "color-contrast": { enabled: false },
      region: { enabled: false },
      "page-has-heading-one": { enabled: false },
      "landmark-one-main": { enabled: false },
    },
  });
  expect(result.violations).toEqual([]);
}

describe("Toggle", () => {
  it("exposes switch state", async () => {
    let value = false;
    const set = vi.fn((next: boolean) => { value = next; });
    function Demo() {
      const [on, setOn] = useState(value);
      return <Toggle checked={on} onChange={(next) => { set(next); setOn(next); }} label="Enabled" />;
    }
    await render(<Demo />);
    const sw = host.querySelector("[role=switch]")!;
    expect(sw.getAttribute("aria-checked")).toBe("false");
    await click(sw);
    expect(set).toHaveBeenCalledWith(true);
    expect(host.querySelector("[role=switch]")!.getAttribute("aria-checked")).toBe("true");
  });
});

describe("Select", () => {
  const opts = [
    { value: "a", label: "Alpha" },
    { value: "b", label: "Beta" },
    { value: "g", label: "Gamma" },
  ];
  function Demo() {
    const [value, setValue] = useState("a");
    return <Select label="Letter" value={value} options={opts} onChange={setValue} />;
  }

  it("opens with arrow keys and exposes active descendant", async () => {
    await render(<Demo />);
    const combo = host.querySelector<HTMLElement>("[role=combobox]")!;
    expect(combo.getAttribute("aria-haspopup")).toBe("listbox");
    combo.focus();
    await press(combo, "ArrowDown");
    const list = host.querySelector<HTMLElement>("[role=listbox]")!;
    expect(combo.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(combo);
    const options = Array.from(host.querySelectorAll<HTMLElement>("[role=option]"));
    expect(combo.getAttribute("aria-controls")).toBe(list.id);
    expect(combo.getAttribute("aria-activedescendant")).toBe(options[0].id);
    await press(list, "ArrowDown");
    expect(combo.getAttribute("aria-activedescendant")).toBe(options[1].id);
    await press(list, "End");
    expect(combo.getAttribute("aria-activedescendant")).toBe(options[2].id);
    await press(list, "Home");
    expect(combo.getAttribute("aria-activedescendant")).toBe(options[0].id);
  });

  it("supports typeahead and Enter selection", async () => {
    await render(<Demo />);
    const combo = host.querySelector<HTMLElement>("[role=combobox]")!;
    combo.focus();
    await press(combo, "Enter");
    const list = host.querySelector<HTMLElement>("[role=listbox]")!;
    await press(list, "g");
    const gamma = Array.from(host.querySelectorAll<HTMLElement>("[role=option]")).find((x) => x.textContent === "Gamma")!;
    expect(combo.getAttribute("aria-activedescendant")).toBe(gamma.id);
    await press(list, "Enter");
    expect(host.querySelector("[role=listbox]")).toBeNull();
    expect(combo.textContent).toContain("Gamma");
    expect(document.activeElement).toBe(combo);
  });
});

describe("Modal", () => {
  it("is a labelled modal dialog, closes on Escape and keeps Tab inside", async () => {
    const close = vi.fn();
    await render(<Modal title="Example" closeLabel="Close" onClose={close}><button type="button">Inside</button></Modal>);
    const dialog = host.querySelector<HTMLElement>("[role=dialog]")!;
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.getAttribute("aria-labelledby")).toBeTruthy();
    expect(document.activeElement).toBe(dialog);
    await press(dialog, "Tab");
    expect(dialog.contains(document.activeElement)).toBe(true);
    await press(document, "Escape");
    expect(close).toHaveBeenCalledOnce();
  });
});

describe("useConfirm", () => {
  it("opens an accessible confirmation and runs the action", async () => {
    const action = vi.fn(async () => {});
    function Demo() {
      const [ui, ask] = useConfirm();
      return <>
        <button type="button" onClick={() => ask({ title: "Delete item", message: "Delete it?", confirmLabel: "Delete", busyLabel: "Deleting", cancelLabel: "Cancel", onConfirm: action })}>Open</button>
        {ui}
      </>;
    }
    await render(<Demo />);
    await click(host.querySelector("button")!);
    const dialog = host.querySelector<HTMLElement>("[role=alertdialog]")!;
    expect(dialog).toBeTruthy();
    expect(dialog.textContent).toContain("Delete it?");
    await click(Array.from(dialog.querySelectorAll("button")).find((x) => x.textContent === "Delete")!);
    expect(action).toHaveBeenCalledOnce();
    expect(host.querySelector("[role=alertdialog]")).toBeNull();
  });

  it("cancels without running the action", async () => {
    const action = vi.fn(async () => {});
    function Demo() {
      const [ui, ask] = useConfirm();
      return <>
        <button type="button" onClick={() => ask({ title: "Delete item", message: "Delete it?", confirmLabel: "Delete", busyLabel: "Deleting", cancelLabel: "Cancel", onConfirm: action })}>Open</button>
        {ui}
      </>;
    }
    await render(<Demo />);
    await click(host.querySelector("button")!);
    const dialog = host.querySelector<HTMLElement>("[role=alertdialog]")!;
    await click(Array.from(dialog.querySelectorAll("button")).find((x) => x.textContent === "Cancel")!);
    expect(action).not.toHaveBeenCalled();
    expect(host.querySelector("[role=alertdialog]")).toBeNull();
  });
});

describe("axe-core", () => {
  it("finds no violations in the select and switch primitives", async () => {
    function Demo() {
      const [value, setValue] = useState("a");
      return <>
        <Toggle checked onChange={() => {}} label="Enabled" description="State is spoken" />
        <Select label="Letter" value={value} onChange={setValue} options={[{ value: "a", label: "Alpha" }, { value: "b", label: "Beta" }]} />
      </>;
    }
    await render(<Demo />);
    const combo = host.querySelector<HTMLElement>("[role=combobox]")!;
    combo.focus();
    await press(combo, "Enter");
    await axeCheck();
  });

  it("finds no violations in a form modal", async () => {
    await render(<Modal as="form" title="Example" closeLabel="Close" onClose={() => {}} onSubmit={(e) => e.preventDefault()} footer={<button className="btn primary">Save</button>}>
      <label>Name <input aria-label="Name" /></label>
    </Modal>);
    await axeCheck();
  });

  it("finds no violations in an open confirmation dialog", async () => {
    function Demo() {
      const [ui, ask] = useConfirm();
      return <>
        <button type="button" onClick={() => ask({ title: "Delete item", message: "Delete it?", confirmLabel: "Delete", busyLabel: "Deleting", cancelLabel: "Cancel", onConfirm: () => {} })}>Open</button>
        {ui}
      </>;
    }
    await render(<Demo />);
    await click(host.querySelector("button")!);
    await axeCheck();
  });
});
