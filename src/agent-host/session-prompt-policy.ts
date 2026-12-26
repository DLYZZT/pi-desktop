import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentSessionSource } from "./session-source";

const TOOLCHAIN_SECTION = /\n*<pi-desktop-toolchain revision="\d+">[\s\S]*?<\/pi-desktop-toolchain>\n*/g;
const SVG_HINT =
  "Desktop can preview static, self-contained diagrams in fenced `svg` blocks. Use a viewBox and no scripts or external resources.";

/** Session-local prompt policy. The SDK owns the transcript and provider prompt. */
export class SessionPromptPolicy {
  private forceEmpty: boolean;
  private toolchainPrompt = "";

  constructor(
    forceEmpty: boolean,
    private readonly manager?: object,
  ) {
    this.forceEmpty = forceEmpty;
  }

  setForceEmpty(forceEmpty: boolean): void {
    this.forceEmpty = forceEmpty;
  }

  setToolchainSummary(revision: number, summary: readonly string[]): void {
    this.toolchainPrompt = [
      `<pi-desktop-toolchain revision="${revision}">`,
      ...summary,
      "</pi-desktop-toolchain>",
    ].join("\n");
  }

  resolve(systemPrompt: string): string {
    if (this.forceEmpty) return "";
    const local = this.manager && getAgentSessionSource(this.manager) === "local";
    const base = systemPrompt.replace(SVG_HINT, "").replace(TOOLCHAIN_SECTION, "").trimEnd();
    return [base, this.toolchainPrompt, local ? SVG_HINT : ""].filter(Boolean).join("\n\n");
  }
}

/** Inline extensions load after filesystem extensions, so the Desktop policy is the final prompt decision. */
export function createDesktopPromptExtension(policy: SessionPromptPolicy) {
  return {
    name: "pi-desktop-prompt",
    hidden: true,
    factory(pi: ExtensionAPI) {
      pi.on("before_agent_start", (event) => ({ systemPrompt: policy.resolve(event.systemPrompt) }));
    },
  };
}
