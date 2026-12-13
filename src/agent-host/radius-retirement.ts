import type { ModelLike } from "../shared/pi-types";
import type { ModelReference } from "../contract/model-settings";

export const radiusReplacement = "deepseek-v4.1-flash";

/** An account's stored catalog can keep the retired ID alive. Leave custom gateways alone. */
export function retiredRadius(model: ModelLike | undefined): boolean {
  if (model?.provider !== "radius" || model.id !== "balanced") return false;
  if (!model.baseUrl) return true;
  return URL.canParse(model.baseUrl) && new URL(model.baseUrl).origin === "https://radius.pi.dev";
}

export function retiredRadiusSelection(
  ref: ModelReference | undefined,
  find: (provider: string, id: string) => ModelLike | undefined,
) {
  if (ref?.provider !== "radius" || ref.modelId !== "balanced") return false;
  const configured = find(ref.provider, ref.modelId);
  return !configured || retiredRadius(configured);
}

export function radiusAvailable(models: readonly ModelLike[]) {
  return models.some((m) => m.provider === "radius" && m.id === radiusReplacement);
}

export function radiusSelectionError(recommend: boolean, auto = false) {
  const where = auto ? "in Auto routing settings" : "before sending";
  const hint = recommend ? " Recommended: radius/" + radiusReplacement + "." : "";
  return new Error(
    "MODEL_SELECTION_REQUIRED: radius/balanced has retired. Choose an available model " + where + "." + hint,
  );
}
