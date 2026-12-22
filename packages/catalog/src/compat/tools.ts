import type { Model } from "../types";
import { resolveCatalogPolicy } from "./catalog-policy";

/** Whether the transport exposes native tools that an empty caller catalog cannot disable. */
export function requiresNativeTools(model: Model): boolean {
	return resolveCatalogPolicy(model).requiresNativeTools === true;
}

/** Whether the model's built-in request adapter never reads `ToolResultMessage.details`. */
export function ignoresToolResultDetails(model: Model): boolean {
	return resolveCatalogPolicy(model).ignoresToolResultDetails === true;
}

/** Whether disabling tools requires a history without prior tool calls or results. */
export function requiresToolFreeHistoryForToolOptOut(model: Model): boolean {
	return resolveCatalogPolicy(model).requiresToolFreeHistoryForToolOptOut === true;
}
