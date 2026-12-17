import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import vm from "node:vm";
import { JSDOM } from "jsdom";

const require = createRequire(import.meta.url);

async function factory(file, browser) {
  let loaded;
  browser.__ModuleLoader__ = { load: (module) => { loaded = module.factory; } };
  const sandbox = {
    window: browser,
    document: browser.document,
    navigator: browser.navigator,
    fetch: browser.fetch ?? globalThis.fetch,
    console,
    structuredClone,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    AbortController,
    AbortSignal,
    TextEncoder,
    TextDecoder,
    HTMLElement: browser.HTMLElement,
    Element: browser.Element,
    Node: browser.Node,
    SVGElement: browser.SVGElement,
    Document: browser.Document,
    ShadowRoot: browser.ShadowRoot,
    HTMLInputElement: browser.HTMLInputElement,
    HTMLTextAreaElement: browser.HTMLTextAreaElement,
    HTMLSelectElement: browser.HTMLSelectElement,
    Event: browser.Event,
    CustomEvent: browser.CustomEvent,
    MouseEvent: browser.MouseEvent,
    HTMLIFrameElement: browser.HTMLIFrameElement,
    KeyboardEvent: browser.KeyboardEvent,
    FocusEvent: browser.FocusEvent,
    performance: globalThis.performance,
    MutationObserver: browser.MutationObserver,
    ResizeObserver: globalThis.ResizeObserver,
    requestAnimationFrame: browser.requestAnimationFrame?.bind(browser) ?? ((cb) => setTimeout(cb, 0)),
    cancelAnimationFrame: browser.cancelAnimationFrame?.bind(browser) ?? clearTimeout,
    getComputedStyle: browser.getComputedStyle?.bind(browser),
    URL,
    URLSearchParams,
  };
  vm.runInNewContext(await readFile(file, "utf8"), sandbox);
  return loaded;
}

export async function loadClient() {
  const browser = globalThis.window ?? new JSDOM("<!doctype html><body></body>").window;
  const pluginFactory = await factory(new URL("../../lib/client.js", import.meta.url), browser);
  const plugin = pluginFactory((name) => {
    if (name === "@deepseek-ai/dsh-client-ui-primitives") {
      return { Menu: () => null };
    }
    return require(name);
  });
  plugin.apply({
    effect: () => () => {},
    slots: {
      inject: () => () => {},
      register: () => () => {},
    },
  });
  return {
    dialogs: plugin.SYNAPSE_DIALOGS,
    panels: plugin.SYNAPSE_PANELS,
  };
}

export function fireChange(element, value) {
  const win = element.ownerDocument?.defaultView ?? globalThis.window;
  const proto = win && element instanceof win.HTMLTextAreaElement
    ? win.HTMLTextAreaElement.prototype
    : win && element instanceof win.HTMLSelectElement
      ? win.HTMLSelectElement.prototype
      : win?.HTMLInputElement?.prototype;
  const descriptor = proto && Object.getOwnPropertyDescriptor(proto, "value");
  if (descriptor?.set) {
    descriptor.set.call(element, value);
  } else {
    element.value = value;
  }
  const EventCtor = win?.Event ?? globalThis.Event;
  element.dispatchEvent(new EventCtor("input", { bubbles: true }));
  element.dispatchEvent(new EventCtor("change", { bubbles: true }));
}

export function fireFocus(element) {
  const win = element.ownerDocument?.defaultView ?? globalThis.window;
  const FocusCtor = win?.FocusEvent ?? globalThis.FocusEvent;
  element.dispatchEvent(new FocusCtor("focusin", { bubbles: true }));
  element.dispatchEvent(new FocusCtor("focus", { bubbles: false }));
}

export function fireBlur(element) {
  const win = element.ownerDocument?.defaultView ?? globalThis.window;
  const FocusCtor = win?.FocusEvent ?? globalThis.FocusEvent;
  element.dispatchEvent(new FocusCtor("focusout", { bubbles: true }));
  element.dispatchEvent(new FocusCtor("blur", { bubbles: false }));
}

export function fireMouseEnter(element) {
  const win = element.ownerDocument?.defaultView ?? globalThis.window;
  const MouseCtor = win?.MouseEvent ?? globalThis.MouseEvent;
  element.dispatchEvent(new MouseCtor("mouseover", { bubbles: true }));
}

export function fireMouseLeave(element) {
  const win = element.ownerDocument?.defaultView ?? globalThis.window;
  const MouseCtor = win?.MouseEvent ?? globalThis.MouseEvent;
  element.dispatchEvent(new MouseCtor("mouseout", { bubbles: true }));
}
