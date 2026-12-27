import { RpcError } from "../contract/types";
import type { ModelLike } from "../shared/pi-types";

/** Only inspect the targets of this submission. Historical tool images may still use SDK placeholders. */
export function assertImageTargets(...targets: (ModelLike | undefined)[]): void {
  if (!targets.length || targets.some((model) => !model?.input?.length))
    throw new RpcError({
      code: "MODEL_IMAGE_UNSUPPORTED",
      message: "Image support could not be verified. Refresh the models or choose an image-capable model.",
      detail: { reason: "unknown" },
    });
  const supported = targets.filter((model) => model?.input?.includes("image"));
  if (supported.length === targets.length) return;
  const candidate = supported[0];
  if (candidate) {
    const model = `${candidate.provider}/${candidate.id}`;
    throw new RpcError({
      code: "MODEL_IMAGE_UNSUPPORTED",
      message: `Only one Auto target accepts images. Select ${model} manually or remove the images.`,
      detail: { reason: "mixed", model },
    });
  }
  throw new RpcError({
    code: "MODEL_IMAGE_UNSUPPORTED",
    message: "This model accepts text only. Choose a model that supports images or remove the images.",
    detail: { reason: "text" },
  });
}
