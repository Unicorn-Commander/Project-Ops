// PO-ROLE-UI-1 P3-b (send-back): behavior tests must RENDER the real
// component with a role/user state and assert what shows; source-text
// substring tests do not count. This kit boots a jsdom window, mounts the
// real component tree with react-dom + React.act, and exposes the seams the
// tests drive: setTestWorkspace / useAuthStore (who the caller is), apiStub
// (what the API answers), alerts (what window.alert received), click /
// text / byAria (what the page shows). No network is possible: @/lib/api is
// stubbed at the import seam (see register.mjs).
import { writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { JSDOM } from "jsdom";
import type { ReactNode } from "react";

/**
 * Opt this test process into the import-seam stubs (api, workspace and
 * client providers) that test-kit/hooks.mjs serves. Call at the top of a
 * render test, BEFORE any component import: the loader hook sees a marker
 * file keyed by PID (the hook thread only gets an env snapshot; each test
 * file is its own process, so the marker is per-file and dies with it).
 */
export function enableRenderStubs() {
  writeFileSync(path.join(os.tmpdir(), `po-render-stubs-${process.pid}`), "");
}

const g = globalThis as Record<string, unknown>;

let dom: JSDOM | undefined;

const GLOBAL_KEYS = [
  "window",
  "document",
  "navigator",
  "location",
  "history",
  "self",
  "HTMLElement",
  "HTMLAnchorElement",
  "HTMLButtonElement",
  "HTMLDivElement",
  "HTMLInputElement",
  "HTMLLabelElement",
  "HTMLSelectElement",
  "HTMLTextAreaElement",
  "SVGElement",
  "SVGSVGElement",
  "Element",
  "Node",
  "NodeFilter",
  "Range",
  "TextNode",
  "DocumentFragment",
  "Event",
  "CustomEvent",
  "MouseEvent",
  "KeyboardEvent",
  "FocusEvent",
  "XMLHttpRequest",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "matchMedia",
  "localStorage",
  "sessionStorage",
  "MutationObserver",
];

/**
 * Long-lived app timers (the toast kit schedules a 1e6 ms removal timer)
 * would keep `node --test` alive after the last assertion. Every global
 * setTimeout scheduled after installDom() is tracked so tests can clear
 * them in their `after` hook.
 */
// The repo type-checks against both DOM and Node timer typings; keep the
// tracked ids opaque and cast at the seam.
const trackedTimers = new Set<unknown>();
let timersPatched = false;
const nativeSetTimeout = globalThis.setTimeout as unknown as (
  fn: (...args: unknown[]) => void,
  ms?: number,
  ...args: unknown[]
) => unknown;
const nativeClearTimeout = globalThis.clearTimeout as unknown as (
  id: unknown,
) => void;

export function clearKitTimers() {
  for (const id of trackedTimers) nativeClearTimeout(id);
  trackedTimers.clear();
}

export const alerts: string[] = [];

let confirmAnswer = true;

export function setConfirmAnswer(answer: boolean) {
  confirmAnswer = answer;
}

export function installDom(): JSDOM["window"] {
  if (dom) return dom.window;
  if (!timersPatched) {
    timersPatched = true;
    globalThis.setTimeout = ((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const id = nativeSetTimeout(fn, ms, ...args);
      trackedTimers.add(id);
      return id;
    }) as unknown as typeof setTimeout;
    globalThis.clearTimeout = ((id?: unknown) => {
      if (id !== undefined && id !== null) trackedTimers.delete(id);
      nativeClearTimeout(id);
    }) as unknown as typeof clearTimeout;
  }
  dom = new JSDOM("<!doctype html><html><head></head><body></body></html>", {
    url: "https://app.example.test/dashboard",
    pretendToBeVisual: true,
  });
  const win = dom.window as unknown as Record<string, unknown>;
  if (!win.matchMedia) {
    win.matchMedia = () => ({
      matches: false,
      media: "",
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    });
  }
  if (!("ResizeObserver" in win)) {
    win.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  if (!("IntersectionObserver" in win)) {
    win.IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    };
  }
  for (const key of GLOBAL_KEYS) {
    Object.defineProperty(g, key, {
      value: win[key],
      configurable: true,
      writable: true,
    });
  }
  g.IS_REACT_ACT_ENVIRONMENT = true;
  const alertSpy = (message?: unknown) => {
    alerts.push(String(message ?? ""));
  };
  const confirmSpy = () => confirmAnswer;
  win.alert = alertSpy;
  win.confirm = confirmSpy;
  g.alert = alertSpy;
  g.confirm = confirmSpy;
  return dom.window;
}

async function importReactAct() {
  const reactModule = (await import("react")) as Record<string, unknown>;
  const react = (reactModule.default ?? reactModule) as {
    act: (cb: () => void | Promise<unknown>) => Promise<unknown>;
  };
  return react.act.bind(react);
}

async function importCreateRoot() {
  const clientModule = (await import("react-dom/client")) as Record<string, unknown>;
  const createRoot =
    clientModule.createRoot ??
    (clientModule.default as Record<string, unknown>)?.createRoot;
  if (typeof createRoot !== "function") {
    throw new Error("react-dom/client createRoot not found");
  }
  return createRoot as (container: Element) => {
    render: (ui: ReactNode) => void;
    unmount: () => void;
  };
}

export interface RenderHandle {
  container: HTMLElement;
  rerender: (ui: ReactNode) => Promise<void>;
  unmount: () => Promise<void>;
}

/** Mount a component tree and settle its effects inside act(). */
export async function render(ui: ReactNode): Promise<RenderHandle> {
  installDom();
  const act = await importReactAct();
  const createRoot = await importCreateRoot();
  const container = (globalThis as { document: Document }).document.createElement("div");
  (globalThis as { document: Document }).document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(ui);
  });
  return {
    container,
    async rerender(next: ReactNode) {
      await act(async () => {
        root.render(next);
      });
    },
    async unmount() {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

/** Flush pending effects / promise chains (act with a macrotask each pass). */
export async function flush(passes = 3) {
  const act = await importReactAct();
  for (let i = 0; i < passes; i += 1) {
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
  }
}

/** Run `fn` (a user interaction) inside act() and settle afterwards. */
export async function interact(fn: () => void | Promise<unknown>) {
  const act = await importReactAct();
  await act(async () => {
    await fn();
  });
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

export async function click(el: Element | null | undefined, label = "target") {
  if (!el) throw new Error(`click: ${label} not found in the rendered page`);
  const doc = (globalThis as { document: Document }).document;
  await interact(() => {
    el.dispatchEvent(
      new (doc.defaultView as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent(
        "click",
        { bubbles: true, cancelable: true },
      ),
    );
  });
}

/** Type into a controlled input the way React's onChange expects. */
export async function typeText(el: Element | null | undefined, value: string, label = "input") {
  if (!el) throw new Error(`typeText: ${label} not found in the rendered page`);
  const view = (el.ownerDocument ??
    (globalThis as { document: Document }).document)
    .defaultView as unknown as {
    HTMLInputElement: { prototype: object };
    Event: typeof Event;
  };
  const setter = Object.getOwnPropertyDescriptor(
    view.HTMLInputElement.prototype,
    "value",
  )?.set as (this: HTMLInputElement, value: string) => void;
  await interact(() => {
    setter.call(el as HTMLInputElement, value);
    el.dispatchEvent(new view.Event("input", { bubbles: true }));
  });
}

/** Text of document.body - covers portal-rendered dialogs and toasts. */
export function bodyText(): string {
  return (globalThis as { document: Document }).document.body.textContent ?? "";
}

export async function setState(fn: () => void) {
  const act = await importReactAct();
  await act(async () => {
    fn();
  });
}

export function text(container: ParentNode): string {
  return container.textContent ?? "";
}

/** Elements whose aria-label equals `exact`. */
export function byAriaLabel(container: ParentNode, exact: string): HTMLElement | null {
  for (const el of Array.from(container.querySelectorAll("[aria-label]"))) {
    if (el.getAttribute("aria-label") === exact) return el as HTMLElement;
  }
  return null;
}

/** Elements whose aria-label starts with `prefix`. */
export function byAriaLabelPrefix(container: ParentNode, prefix: string): HTMLElement[] {
  const found: HTMLElement[] = [];
  for (const el of Array.from(container.querySelectorAll("[aria-label]"))) {
    if ((el.getAttribute("aria-label") ?? "").startsWith(prefix)) {
      found.push(el as HTMLElement);
    }
  }
  return found;
}

/** Buttons (or any element) whose trimmed text equals `exact`. */
export function byText(container: ParentNode, exact: string): HTMLElement | null {
  const walker = (
    container.ownerDocument ??
    (globalThis as { document: Document }).document
  ).createTreeWalker(container, 4 /* NodeFilter.SHOW_TEXT */);
  let node = walker.nextNode();
  while (node) {
    if ((node.textContent ?? "").trim() === exact) {
      const el = node.parentElement;
      if (el) return el;
    }
    node = walker.nextNode();
  }
  return null;
}

export function resetDomState() {
  installDom();
  alerts.length = 0;
  setConfirmAnswer(true);
  (globalThis as { localStorage: Storage }).localStorage.clear();
}
