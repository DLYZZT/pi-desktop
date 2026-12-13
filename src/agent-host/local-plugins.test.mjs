import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { importTestBundle } from "#test-bundle";

const { applyPluginActionInProcess, readPlugins } = await importTestBundle("local-plugin-actions", {
  packages: "external",
  entryPoints: [path.join(import.meta.dirname, "plugins-service.ts")],
});

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "pi-local-plugin-"));
  const agent = path.join(root, "home", ".pi", "agent"),
    cwd = path.join(root, "project");
  const old = process.env.PI_CODING_AGENT_DIR;
  t.after(() => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  process.env.PI_CODING_AGENT_DIR = agent;
  for (const dir of [agent, path.join(cwd, ".pi")]) mkdirSync(dir, { recursive: true });
  new ProjectTrustStore(agent).set(cwd, true);
  function createPackage(dir, version = "1.0.0") {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "qa-plugin", version, pi: { extensions: ["./index.ts"] } }),
    );
    writeFileSync(path.join(dir, "index.ts"), "export default function () {}");
  }
  function act(action, scope, source) {
    return applyPluginActionInProcess({ action, scope, source, cwd });
  }
  return { root, cwd, agent, createPackage, act };
}

for (const scope of ["project", "global"])
  test(
    "local " + scope + " plugin actions resolve saved relative paths and survive a fresh settings read",
    async (t) => {
      const f = fixture(t),
        dir = path.join(f.root, "qa plugin");
      f.createPackage(dir);
      const installed = await f.act("install", scope, dir);
      const entry = installed.packages.find((p) => p.scope === scope);
      assert.ok(entry);
      assert.equal(entry.source, path.relative(scope === "project" ? path.join(f.cwd, ".pi") : f.agent, dir));
      assert.equal(entry.counts.extensions, 1);
      f.createPackage(dir, "1.1.0");
      const updated = await f.act("update", scope, entry.source);
      assert.equal(updated.packages[0].version, "1.1.0");
      await f.act("disable", scope, entry.source);
      const savedFilters = () => JSON.parse(readFileSync(path.join(f.agent, "pi-desktop-plugin-filters.json"), "utf8"));
      assert.deepEqual(Object.values(savedFilters()), [entry.source]);
      const removed = await f.act("remove", scope, entry.source);
      assert.deepEqual(removed.packages, []);
      assert.equal(removed.totals.extensions, 0);
      assert.deepEqual((await readPlugins(f.cwd)).packages, []);
      assert.equal(existsSync(path.join(dir, "index.ts")), true, "source files remain owned by the user");
      assert.deepEqual(savedFilters(), {});
      await assert.rejects(f.act("remove", scope, entry.source), /removed|configured|reload|changed/i);
    },
  );

test("same relative spelling in two scopes resolves independently, including a missing directory", async (t) => {
  const f = fixture(t);
  const local = path.join(f.cwd, ".pi", "addon"),
    global = path.join(f.agent, "addon");
  f.createPackage(local);
  f.createPackage(global, "2.0.0");
  await f.act("install", "global", global);
  await f.act("install", "project", local);
  rmSync(local, { recursive: true });
  const result = await f.act("remove", "project", "addon");
  assert.deepEqual(
    result.packages.map((p) => [p.scope, p.version]),
    [["global", "2.0.0"]],
  );
  assert.deepEqual(JSON.parse(readFileSync(path.join(f.agent, "settings.json"))).packages, ["addon"]);
});
