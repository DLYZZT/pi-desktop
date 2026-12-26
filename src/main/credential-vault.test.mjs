import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const { CredentialVault, safeStorage } = await importTestBundle("channel-vault", {
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "ts",
    contents: 'export { CredentialVault } from "./credential-vault.ts"; export { safeStorage } from "electron";',
  },
  plugins: [
    {
      name: "test-credential-storage",
      setup(build) {
        build.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "fixture" }));
        build.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
          contents: "export const safeStorage = { probes: 0, isEncryptionAvailable() {this.probes++; return false;} };",
        }));
      },
    },
  ],
});

test("listing missing channel secrets never prompts for OS credentials but existing secrets still require encryption", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "pi-vault-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "channels.secrets.json");
  const vault = new CredentialVault(file);
  const key = "channel:weixin:offline";
  assert.equal(vault.get(key), null);
  writeFileSync(file, JSON.stringify({ version: 1, entries: { [key]: "fixture" } }));
  assert.equal(vault.get("channel:weixin:other"), null);
  assert.throws(() => vault.get("invalid"), /Invalid channel credential key/);
  assert.equal(safeStorage.probes, 0);
  assert.throws(() => vault.get(key), /encryption is unavailable/);
  assert.throws(() => vault.set(key, {}), /encryption is unavailable/);
  assert.equal(safeStorage.probes, 2);
});
