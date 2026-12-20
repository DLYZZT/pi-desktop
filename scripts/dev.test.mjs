import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { pathToFileURL } from "node:url";
import path from "node:path";

import { waitForViteReady } from "./dev.mjs";

test("Vite readiness retries failures until an OK health response", async () => {
  let clock = 0;
  let calls = 0;
  await waitForViteReady("http://127.0.0.1:5173", {
    fetch: async () => {
      calls += 1;
      if (calls === 1) throw new Error("ECONNREFUSED");
      return { ok: calls === 3, status: 503 };
    },
    now: () => clock,
    sleep: async (delay) => {
      clock += delay;
    },
    timeoutMs: 1_000,
    intervalMs: 100,
  });
  assert.equal(calls, 3);
  assert.equal(clock, 200);
});

test("Vite readiness has a total timeout with the last failure", async () => {
  let clock = 0;
  await assert.rejects(
    waitForViteReady("http://127.0.0.1:5173", {
      fetch: async () => ({ ok: false, status: 503 }),
      now: () => clock,
      sleep: async (delay) => {
        clock += delay;
      },
      timeoutMs: 250,
      intervalMs: 100,
    }),
    /within 250ms \(last failure: HTTP 503\)/,
  );
  assert.equal(clock, 250);
});

for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"]) {
  // Node cannot deliver these signals to another process on Windows.
  test(
    `${signal} stops the dev children instead of leaving them behind`,
    { skip: process.platform === "win32" },
    async (t) => {
      const devUrl = pathToFileURL(path.join(import.meta.dirname, "dev.mjs")).href;
      const script = `
      import { createDevRuntime, stopOnSignals } from ${JSON.stringify(devUrl)};
      const runtime = createDevRuntime();
      stopOnSignals(runtime);
      const child = runtime.run("sleeper", process.execPath, ["-e", "console.log('up'); setInterval(() => {}, 1000)"]);
      console.log("pid " + child.pid);
    `;
      const parent = spawn(process.execPath, ["--input-type=module", "-e", script], {
        stdio: ["ignore", "pipe", "inherit"],
      });
      let output = "";
      let childPid = 0;
      t.after(() => {
        parent.kill("SIGKILL");
        if (childPid && isAlive(childPid)) process.kill(childPid, "SIGKILL");
      });
      await new Promise((resolve) => {
        parent.stdout.on("data", (chunk) => {
          output += chunk;
          childPid = Number(/pid (\d+)/.exec(output)?.[1] ?? 0);
          if (childPid && output.includes("up")) resolve();
        });
      });
      parent.kill(signal);
      const [code] = await once(parent, "exit");
      assert.equal(code, 0);
      for (let attempt = 0; attempt < 100 && isAlive(childPid); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(isAlive(childPid), false, "the child outlived the dev script");
    },
  );
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
