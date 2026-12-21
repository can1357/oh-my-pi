export interface PlanModeState {
	enabled: boolean;
	planFilePath: string;
	workflow?: "parallel" | "iterative";
	reentry?: boolean;
	/** `/plan-orchestrate`: the plan designs a `task` subagent fan-out; approval executes it as an orchestrator. */
	orchestrate?: boolean;
}
