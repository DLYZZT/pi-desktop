import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { RadiusBilling } from "../contract/types";
import { AUTO_ROUTING_PROVIDER } from "../contract/model-settings";
import { getRadiusCreditPool } from "./pi-sdk-core";

/** Preserve Pi's own notification path. Only a verified pool may cross MessagePort. */
export function observeBilling(session: AgentSession, emit: (value: RadiusBilling | null) => void) {
  let current: RadiusBilling | null = null;
  const prior = session.agent.onResponse;
  let active = true;
  const update = (next: RadiusBilling | null) => {
    if (
      !active ||
      (next?.provider === current?.provider && next?.modelId === current?.modelId && next?.pool === current?.pool)
    )
      return;
    current = next;
    emit(next);
  };
  const observe: NonNullable<typeof prior> = async (response, model) => {
    const done = prior?.(response, model);
    if (active && response.status >= 200 && response.status < 300) {
      const selected = session.model;
      const matches =
        selected?.provider === AUTO_ROUTING_PROVIDER ||
        (selected?.id === model.id && selected.provider === model.provider);
      const pool = matches && model.api === "pi-messages" ? getRadiusCreditPool(session, model) : undefined;
      update(pool ? { provider: model.provider, modelId: model.id, pool } : null);
    }
    await done;
  };
  session.agent.onResponse = observe;
  return {
    snapshot: () => current,
    clear: () => update(null),
    dispose: () => {
      active = false;
      if (session.agent.onResponse === observe) session.agent.onResponse = prior;
    },
  };
}
