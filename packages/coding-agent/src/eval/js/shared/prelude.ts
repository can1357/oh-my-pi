import orchestrationPrelude from "./orchestration-prelude.txt" with { type: "text" };
import javascriptPrelude from "./prelude.txt" with { type: "text" };

export const JAVASCRIPT_ORCHESTRATION_PRELUDE = orchestrationPrelude;
export const JAVASCRIPT_ORCHESTRATION_EXPORTS = [
	"output",
	"wait",
	"AgentHandle",
	"CompletionHandle",
	"completion",
	"judge",
	"judgeBatch",
	"JudgmentBatch",
	"JudgmentItem",
	"agent",
	"workpool",
	"WorkPool",
	"budget",
] as const;
export const JAVASCRIPT_PRELUDE_SOURCE = `${javascriptPrelude}\n${orchestrationPrelude}`;
