/**
 * dsh-synapse client-bundle build (tsdown) — the standard DSH client pipeline:
 * plain-ESM source bundled to CJS and wrapped in the __ModuleLoader__.load
 * shell the web profile requires. Platform shell modules stay external;
 * @dsh-plugin/dsh-config-api, @dsh-plugin/dsh-ui-components, Arco, and
 * react-markdown bundle cleanly for browser execution.
 */
import { fileURLToPath } from "node:url";
import { arcoStyle } from "./scripts/arco-style.mjs";

const CLIENT_EXTERNALS = [
  "react",
  "react/jsx-runtime",
  "react/jsx-dev-runtime",
  "react-dom",
  "react-dom/client",
  "@deepseek-ai/cordis",
  "@deepseek-ai/dsh-client-ui-slots",
  "@deepseek-ai/dsh-client-ui-primitives",
];

export default {
  entry: {
    client: fileURLToPath(new URL("./src/client/index.tsx", import.meta.url)),
  },
  outDir: fileURLToPath(new URL("./lib", import.meta.url)),
  format: "cjs",
  platform: "browser",
  dts: false,
  sourcemap: true,
  clean: false,
  plugins: [arcoStyle()],
  deps: {
    neverBundle: CLIENT_EXTERNALS,
    alwaysBundle: (id) => !CLIENT_EXTERNALS.includes(id),
    onlyBundle: false,
  },
  inputOptions: {
    platform: "browser",
    resolve: {
      conditionNames: ["browser", "import", "require", "default"],
    },
  },
  define: {
    "process.env.NODE_ENV": JSON.stringify(
      process.env.NODE_ENV ?? "production",
    ),
    "import.meta.env.MODE": JSON.stringify(
      process.env.NODE_ENV ?? "production",
    ),
    "import.meta.env": JSON.stringify({
      MODE: process.env.NODE_ENV ?? "production",
    }),
  },
  outputOptions: {
    entryFileNames: "client.js",
    banner:
      'window.__ModuleLoader__.load({ id: "@dsh-plugin/dsh-synapse", factory: (require) => {',
    footer: "return module.exports; } });",
    intro: "var module = { exports: {} }; var exports = module.exports;",
    codeSplitting: false,
  },
};
