import type { RpcServer } from "../../contract/rpc.ts";
import { HerdrBridge } from "./bridge.ts";

let bridge: HerdrBridge | null = null;

export function initializeHerdrBridge(
  server: RpcServer,
  options: { assertAllowedPath?: (target: string) => Promise<void> } = {},
): HerdrBridge {
  bridge ??= new HerdrBridge(server, {
    ...options,
    // Main decides whether to notify: it knows the setting and the window, and outlives the Renderer.
    onAttention: (attention) => process.parentPort?.postMessage({ type: "herdr-agent-attention", attention }),
  });
  return bridge;
}

export function peekHerdrBridge(): HerdrBridge | null {
  return bridge;
}

export function clearHerdrBridge(instance: HerdrBridge): void {
  if (bridge === instance) bridge = null;
}
