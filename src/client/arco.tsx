import arcoCss from "@arco-design/web-react/dist/css/arco.min.css?inline";
import "@arco-design/web-react/es/_util/react-19-adapter.js";

export * as Arco from "@arco-design/web-react/es/index.js";
export { default as Markdown } from "react-markdown";
export { Scrollbar } from "@dsh-plugin/dsh-ui-components";

let styleMounts = 0;
let styleEl: HTMLStyleElement | undefined;
let themeObserver: MutationObserver | undefined;
let previousTheme: string | null = null;
let appliedTheme: string | null = null;

/** 安装去全局重置后的 Arco 样式并跟随宿主深浅主题。 */
export function installArco(): () => void {
  styleMounts += 1;
  if (styleMounts === 1 && typeof document !== "undefined" && document.head) {
    const existing = document.head.querySelector<HTMLStyleElement>("style[data-synapse-arco]");
    styleEl = existing ?? document.createElement("style");
    styleEl.setAttribute("data-synapse-arco", "");
    styleEl.textContent = arcoCss;
    if (!existing) document.head.appendChild(styleEl);

    const body = document.body;
    if (body) {
      previousTheme = body.getAttribute("arco-theme");
      const sync = () => {
        appliedTheme = body.hasAttribute("data-ds-dark-theme") ? "dark" : null;
        if (appliedTheme === null) body.removeAttribute("arco-theme");
        else body.setAttribute("arco-theme", appliedTheme);
      };
      sync();
      if (typeof MutationObserver === "function") {
        themeObserver = new MutationObserver(sync);
        themeObserver.observe(body, {
          attributes: true,
          attributeFilter: ["data-ds-dark-theme"],
        });
      }
    }
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    styleMounts = Math.max(0, styleMounts - 1);
    if (styleMounts > 0) return;
    themeObserver?.disconnect();
    themeObserver = undefined;
    styleEl?.remove();
    styleEl = undefined;
    if (typeof document !== "undefined" && document.body) {
      const body = document.body;
      if (body.getAttribute("arco-theme") === appliedTheme) {
        if (previousTheme === null) body.removeAttribute("arco-theme");
        else body.setAttribute("arco-theme", previousTheme);
      }
    }
    previousTheme = null;
    appliedTheme = null;
  };
}
