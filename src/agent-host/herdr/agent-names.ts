import { HERDR_AGENT_ALIAS_MAX_LENGTH, type HerdrStartableAgentKind } from "../../contract/herdr";

/** Herdr requires unique Agent names in a Session: claude, claude-2, claude-3… */
export function nextAgentName(kind: HerdrStartableAgentKind, taken: ReadonlySet<string>): string {
  if (!taken.has(kind)) return kind;
  for (let index = 2; ; index += 1) {
    const suffix = `-${index}`;
    const name = `${kind.slice(0, HERDR_AGENT_ALIAS_MAX_LENGTH - suffix.length)}${suffix}`;
    if (!taken.has(name)) return name;
  }
}
