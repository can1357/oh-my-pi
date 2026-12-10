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
