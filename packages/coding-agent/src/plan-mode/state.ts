export type PlanModeStyle = "spec" | "design";

export interface PlanModeState {
	enabled: boolean;
	planFilePath: string;
	workflow?: "parallel" | "iterative";
	style?: PlanModeStyle;
	reentry?: boolean;
}

export function planModeLabel(style?: PlanModeStyle): "Design" | "Plan" {
	return style === "design" ? "Design" : "Plan";
}

export function filterStalePlanModeContextMessages<T extends { role: string; customType?: string; details?: unknown }>(
	messages: T[],
	state: PlanModeState | undefined,
): T[] {
	const activeStyle = state?.enabled ? (state.style ?? "spec") : undefined;
	const isStale = (message: T) =>
		message.role === "custom" &&
		message.customType === "plan-mode-context" &&
		(activeStyle === undefined ||
			((message.details as { style?: string } | undefined)?.style ?? "spec") !== activeStyle);
	return messages.some(isStale) ? messages.filter(message => !isStale(message)) : messages;
}
