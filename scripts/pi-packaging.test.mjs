import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { validateProductionSemver } from "./pi-runtime-contract.mjs";
import {
  assertFileSetSources,
  assertLockedPackage,
  createPiAuthoringFileSets,
  installedPiPackaging,
  validatePiAuthoringAssets,
  validatePiNotices,
} from "./pi-packaging.mjs";

const root = path.resolve(import.meta.dirname, "..");

test("a nested unpatched semver must not hide behind a patched root", () => {
  const packages = new Map([["node_modules/semver/package.json", { version: "7.8.6" }]]);
  const options = { exists: (file) => packages.has(file), readPackage: (file) => packages.get(file) };
  const parents = ["@earendil-works/pi-coding-agent", "electron-updater"];
  for (const p of parents) packages.set("node_modules/" + p + "/package.json", {});
  validateProductionSemver(options);
  for (const p of parents) {
    const file = "node_modules/" + p + "/node_modules/semver/package.json";
    packages.set(file, { version: "7.7.4" });
    assert.throws(() => validateProductionSemver(options), /Unpatched production semver/);
    packages.delete(file);
  }
});

for (const layout of ["hoisted", "nested"]) {
  test(`Pi ${layout} authoring assets keep imports, catalogs, docs and native modules complete`, () => {
    const coding = "node_modules/@earendil-works/pi-coding-agent";
    const prefix = layout === "nested" ? `${coding}/` : "";
    const manifests = new Map();
    const graph = new Map();
    const files = new Set();
    for (const name of ["pi-coding-agent", "pi-ai", "pi-tui", "pi-telemetry", "pi-schema", "pi-mcp"]) {
      const directory = `${name === "pi-coding-agent" ? "" : prefix}node_modules/@earendil-works/${name}`;
      graph.set(directory, "1.0.4");
      manifests.set(`${directory}/package.json`, { name: `@earendil-works/${name}`, types: "./dist/index.d.ts" });
      files.add(`${directory}/dist/index.d.ts`);
      if (name === "pi-ai") files.add(`${directory}/dist/providers/data/amazon-bedrock.json`);
      if (name === "pi-tui") files.add(`${directory}/native/darwin/prebuilds/darwin-arm64/darwin-platform.node`);
      if (name === "pi-schema")
        for (const entry of ["README.md", "dist/formats/index.d.ts", "THIRD_PARTY_NOTICES/typebox-LICENSE"])
          files.add(`${directory}/${entry}`);
      if (name === "pi-mcp") files.add(`${directory}/THIRD_PARTY_NOTICES/modelcontextprotocol-typescript-sdk.txt`);
    }
    for (const entry of ["README.md", "CHANGELOG.md", "docs/sdk.md", "docs/extensions.md", "docs/codemode.md"])
      files.add(`${coding}/${entry}`);
    const options = {
      graph,
      readPackage: (entry) => manifests.get(entry),
      exists: (entry) => files.has(entry),
      platform: "darwin",
      arch: "arm64",
    };
    assert.equal(validatePiAuthoringAssets(options).size, files.size);
    for (const entry of [...files]) {
      files.delete(entry);
      assert.throws(() => validatePiAuthoringAssets(options), /asset is missing/);
      files.add(entry);
    }
    const sets = createPiAuthoringFileSets(options);
    const ai = sets.find((entry) => entry.from.endsWith("/pi-ai"));
    assert.equal(ai.filter.includes("package.json"), layout === "nested");
    assert.equal(ai.filter.includes("dist/**/*.js"), layout === "nested");
    assert.equal(ai.filter.includes("dist/**/*.json"), layout === "nested");
    assert.ok(ai.filter.includes("dist/**/*.d.ts"));
    assert.ok(sets.find((entry) => entry.from === coding).filter.includes("docs/**/*"));
    for (const name of ["pi-schema", "pi-mcp"]) {
      const fileSet = sets.find((entry) => entry.from.endsWith(`/${name}`));
      assert.equal(fileSet.filter.includes("THIRD_PARTY_NOTICES/**/*"), layout === "nested");
    }
  });
}

test("a missing FileSet source fails before electron-builder can silently omit it", () => {
  assert.throws(
    () => assertFileSetSources(root, [{ from: "node_modules/missing-fixture", filter: ["**/*"] }], () => false),
    /FileSet source is missing/,
  );
  assert.doesNotThrow(() => assertFileSetSources(root, ["out/**/*", { from: "node_modules" }]));
});

test("Pi notices reject stale versions, missing attribution, and incomplete vendored licenses", () => {
  const { graph } = installedPiPackaging(root);
  const notice = readFileSync(path.join(root, "THIRD_PARTY_NOTICES.md"), "utf8");
  const readFile = (entry) => readFileSync(path.join(root, entry), "utf8");
  const options = { graph, readFile, readPackage: (entry) => JSON.parse(readFile(entry)), notice };
  assert.doesNotThrow(() => validatePiNotices(options));
  for (const directory of graph.keys()) {
    const { name, version } = options.readPackage(`${directory}/package.json`);
    const line = notice.split("\n").find((entry) => entry.includes(`\`${name}\``));
    for (const broken of ["", line.replace(version, "0.0.0"), line.replace(`/blob/v${version}/`, "/blob/v0.0.0/")])
      assert.throws(() => validatePiNotices({ ...options, notice: notice.replace(line, broken) }), /missing or stale/);
  }
  for (const [file, attribution] of [
    ["typebox-LICENSE", "Copyright (c) 2017-2026 Haydn Paterson"],
    ["modelcontextprotocol-typescript-sdk.txt", "Copyright (c) 2024 Anthropic, PBC"],
  ]) {
    assert.throws(() => validatePiNotices({ ...options, notice: notice.replace(attribution, "") }), /attribution/);
    assert.throws(
      () =>
        validatePiNotices({ ...options, readFile: (entry) => (entry.endsWith(file) ? attribution : readFile(entry)) }),
      /license text/,
    );
  }
});

test("ASAR package validation handles hoisting but rejects stale, unknown and contradictory locked versions", () => {
  const name = "@earendil-works/pi-tui";
  const directory = `node_modules/${name}`;
  const nested = `node_modules/@earendil-works/pi-coding-agent/${directory}`;
  const manifest = { name, version: "1.0.4" };
  const lock = { packages: { [nested]: { version: "1.0.4" } } };
  assert.doesNotThrow(() => assertLockedPackage(lock, directory, manifest));
  assert.throws(() => assertLockedPackage(lock, directory, { ...manifest, version: "1.0.3" }), /lockfile/);
  assert.throws(() => assertLockedPackage({ packages: {} }, directory, manifest), /lockfile/);
  lock.packages[directory] = { version: "1.0.3" };
  assert.throws(() => assertLockedPackage(lock, directory, manifest), /lockfile/);
});

test("the actual electron-builder loader resolves the inherited Pi configuration for every package entrypoint", async (t) => {
  const require = createRequire(import.meta.url);
  const builderRequire = createRequire(require.resolve("electron-builder/package.json"));
  // Route the builder's multi-write stdout logging through the test reporter.
  // Under a busy Windows Node 22 runner it can otherwise corrupt child IPC output.
  const { log } = builderRequire("builder-util");
  t.mock.method(log, "info", (fields, message) => t.diagnostic(`${message}: ${fields.file}`));
  const { getConfig } = builderRequire("app-builder-lib/out/util/config/config.js");
  const config = await getConfig(root);
  const { getMainFileMatchers } = builderRequire("app-builder-lib/out/fileMatcher.js");
  for (const target of ["mac", "win", "linux"]) {
    const matchers = getMainFileMatchers(
      root,
      path.join(root, "app"),
      (s) => s,
      config[target],
      { info: { config, projectDir: root, buildResourcesDir: "build", debugLogger: { isEnabled: false } } },
      path.join(root, "dist", "preview"),
      false,
    );
    const appMatchers = matchers.filter((m) => m.from === root);
    assert.ok(appMatchers.some((m) => m.patterns.includes("out/**/*")));
    for (const matcher of appMatchers)
      assert.ok(!matcher.patterns.includes("**/*"), target + " must never walk the whole working tree");
  }

  const { graph, files } = installedPiPackaging(root);
  assertFileSetSources(root, config.files);
  for (const directory of graph.keys()) {
    assert.ok(
      config.files.some((entry) => entry.from === directory && entry.to === directory),
      directory,
    );
  }
  for (const entry of files) {
    assert.ok(existsSync(path.join(root, entry.from)), entry.from);
    const effective = config.files.find((item) => item.from === entry.from && item.to === entry.to);
    assert.ok(effective, entry.from);
    for (const pattern of entry.filter) assert.ok(effective.filter.includes(pattern), `${entry.from}: ${pattern}`);
  }
  assert.equal(config.appId, "app.dlyzzt.pi-agent-desktop");
  assert.equal(config.linux.executableArgs.includes("--no-sandbox"), false);
});
