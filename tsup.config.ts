import { defineConfig } from "tsup";
import { readFileSync } from "node:fs";

const packageJson = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as {
  dependencies?: Record<string, string>;
};
const expectedPiVersion = packageJson.dependencies?.["@earendil-works/pi-coding-agent"];
if (!expectedPiVersion || !/^\d+\.\d+\.\d+$/.test(expectedPiVersion)) {
  throw new Error("@earendil-works/pi-coding-agent must be an exact dependency");
}
const piVersionDefine = {
  "process.env.PI_DESKTOP_EXPECTED_PI_VERSION": JSON.stringify(expectedPiVersion),
};

export default defineConfig([
  {
    entry: {
      main: "src/main/main.ts",
    },
    format: ["cjs"],
    platform: "node",
    target: "node22",
    outDir: "out/main",
    clean: false,
    sourcemap: true,
    // electron-updater is a production runtime dependency and resolves its
    // provider/platform implementation dynamically from the packaged app.
    external: ["electron", "electron-updater"],
    splitting: false,
    treeshake: true,
    define: piVersionDefine,
    outExtension() {
      return { js: ".js" };
    },
  },
  {
    // ESM — pi-coding-agent only exports "import" condition
    entry: {
      "agent-host": "src/agent-host/index.ts",
      "plugin-worker": "src/agent-host/plugin-worker.ts",
      "managed-process-worker": "src/agent-host/managed-process/worker.ts",
      "terminal-worker": "src/agent-host/terminal/worker.ts",
      "mcp-stdio-launcher": "src/agent-host/mcp/stdio-launcher.ts",
      "mcp-runtime-fixture": "src/agent-host/mcp/runtime-fixture.ts",
    },
    format: ["esm"],
    platform: "node",
    target: "node22",
    outDir: "out/main",
    clean: false,
    sourcemap: true,
    external: [
      "electron",
      "@earendil-works/pi-coding-agent",
      "@earendil-works/pi-ai",
      "@earendil-works/pi-agent-core",
      "@earendil-works/pi-tui",
      "@earendil-works/pi-mcp",
      // Keep the adjacent silk.wasm asset resolvable from the packaged dependency.
      "silk-wasm",
      // Native module: loaded from its signed prebuild, only by terminal-worker.
      "node-pty",
    ],
    // Preserve lazy adapter boundaries, including external SDK imports.
    splitting: true,
    treeshake: true,
    define: piVersionDefine,
    banner: {
      // utilityProcess doesn't set import.meta.url the same way; help CJS interop
      js: "",
    },
    outExtension() {
      return { js: ".mjs" };
    },
  },
  {
    entry: {
      preload: "src/preload/preload.ts",
    },
    format: ["cjs"],
    platform: "browser",
    target: "es2022",
    outDir: "out/preload",
    clean: false,
    sourcemap: true,
    external: ["electron"],
    splitting: false,
    treeshake: true,
    outExtension() {
      return { js: ".js" };
    },
  },
]);
