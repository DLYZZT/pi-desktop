import type { AgentSessionLike } from "../shared/pi-types";
import { RpcError } from "../contract/types";
import type { BuiltinAgentCommands } from "../contract/agent-commands";
import type { AgentEvent } from "./rpc-manager";
import { checkImageSubmission } from "./auto-routing";

interface PromptHost {
  enqueue(task: () => Promise<void>): Promise<void>;
  prepare(sync: boolean): Promise<void>;
  begin(): void;
  emit(event: AgentEvent): void;
  settled(): { aborted: boolean } | undefined;
}

/** The RPC acknowledges admission, while the queue stays occupied until the full turn settles. */
export function dispatchPrompt(
  session: AgentSessionLike,
  command: Record<string, unknown>,
  host: PromptHost,
): Promise<null> {
  const { images, message, streamingBehavior } = command as BuiltinAgentCommands["prompt"]["params"];
  const clientRunId =
    typeof command.clientRunId === "number" && Number.isSafeInteger(command.clientRunId)
      ? command.clientRunId
      : undefined;
  return new Promise((resolve, reject) => {
    // Legacy text commands remain fire-and-forget. Image validation must reject the original
    // command before the SDK can persist a user entry or the client can request an auto-title.
    let pending = !!images?.length;
    if (!pending) resolve(null);
    const invoke = async () => {
      await host.prepare(!streamingBehavior);
      if (images?.length) checkImageSubmission(session);
      if (!streamingBehavior) host.begin();
      const operation = session.prompt(message, {
        ...(images?.length ? { images } : {}),
        ...(streamingBehavior ? { streamingBehavior } : {}),
        source: "rpc",
      });
      if (pending) {
        pending = false;
        resolve(null);
      }
      return operation;
    };
    const done = () => {
      if (!streamingBehavior) host.emit({ type: "prompt_done", clientRunId });
    };
    const operation = streamingBehavior ? invoke() : host.enqueue(invoke);
    void operation.then(done, (error: unknown) => {
      if (pending) {
        reject(error);
        return;
      }
      const settled = host.settled();
      host.emit({
        type: "prompt_error",
        clientRunId,
        ...(error instanceof RpcError ? { errorCode: error.code } : {}),
        ...(settled ? { aborted: settled.aborted } : {}),
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      done();
    });
  });
}
