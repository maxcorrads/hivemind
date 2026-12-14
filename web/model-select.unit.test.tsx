import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { Window } from "happy-dom";
import { act, useState } from "react";

const window = new Window({ url: "http://localhost/" });
Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement,
  HTMLSelectElement: window.HTMLSelectElement, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
const { CUSTOM_MODEL, ModelSelect } = await import("./ModelSelect.tsx");
after(() => window.happyDOM.close());

let unmounts: Array<() => void> = [];
afterEach(() => {
  for (const unmount of unmounts.reverse()) unmount();
  unmounts = [];
  document.body.innerHTML = "";
});

/** Mounts the picker with its model and effort held as a parent would, and records every change. */
async function mount(software: string, initial = { model: "", effort: "" }) {
  const changes: Array<{ model: string; effort: string }> = [];
  function Harness() {
    const [state, setState] = useState(initial);
    return <ModelSelect software={software} model={state.model} effort={state.effort}
      onChange={next => { changes.push(next); setState(next); }} />;
  }
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  await act(async () => root.render(<Harness />));
  unmounts.push(() => act(() => root.unmount()));
  const label = (text: string) => Array.from(host.querySelectorAll("label")).find(l => l.firstChild?.textContent?.trim() === text);
  const select = (text: string) => label(text)?.querySelector("select") as unknown as HTMLSelectElement | undefined;
  const input = () => label("Custom model")?.querySelector("input") as unknown as HTMLInputElement | undefined;
  const choose = async (text: string, value: string) => {
    const control = select(text);
    assert.ok(control, text);
    await act(async () => {
      control.value = value;
      control.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
    });
  };
  const type = async (value: string) => {
    const control = input();
    assert.ok(control, "Custom model");
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(control, value);
      control.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
    });
  };
  const efforts = () => Array.from(select("Effort")?.options ?? []).map(option => option.value);
  return { host, changes, select, input, choose, type, efforts };
}

test("Custom model… takes a model typed by hand, with an effort, for Codex", async () => {
  const f = await mount("codex");
  assert.equal(f.input(), undefined);
  await f.choose("Model", CUSTOM_MODEL);
  assert.equal(f.select("Model")?.value, CUSTOM_MODEL);
  assert.equal(f.input()?.value, "");
  await f.type("gpt-6.4-astra");
  await f.choose("Effort", "ultra");
  assert.deepEqual(f.changes.at(-1), { model: "gpt-6.4-astra", effort: "ultra" });
  assert.ok(f.efforts().includes("ultra"));
  assert.ok(f.efforts().includes("persistent"));
  assert.equal(f.host.querySelector('[role="alert"]'), null);
});

test("a saved model that is in no list opens as custom, and a listed one closes the field", async () => {
  const f = await mount("claude-tw", { model: "claude-opus-6", effort: "high" });
  assert.equal(f.select("Model")?.value, CUSTOM_MODEL);
  assert.equal(f.input()?.value, "claude-opus-6");
  assert.equal(f.select("Effort")?.value, "high");
  assert.equal(f.efforts().includes("ultra"), false, "ultra is only for Codex");
  assert.equal(f.efforts().includes("persistent"), false, "persistent is only for Codex");
  await f.choose("Model", "claude:opus::xhigh");
  assert.deepEqual(f.changes.at(-1), { model: "opus", effort: "xhigh" });
  assert.equal(f.input(), undefined);
});

test("the field stays open while it is cleared, and says when the text is not one model token", async () => {
  const f = await mount("codex", { model: "gpt-6.4-astra", effort: "" });
  await f.type("");
  assert.ok(f.input(), "an empty field stays open");
  await f.type("gpt 6 astra");
  assert.match(f.host.querySelector('[role="alert"]')?.textContent ?? "", /Model must be one token/);
  assert.equal(f.input()?.getAttribute("aria-invalid"), "true");
});

test("Cursor and OpenCode get no effort for a custom model", async () => {
  for (const software of ["agent", "opencode"]) {
    const f = await mount(software);
    await f.choose("Model", CUSTOM_MODEL);
    assert.ok(f.input(), software);
    assert.equal(f.select("Effort"), undefined, software);
  }
});
