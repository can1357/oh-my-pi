import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { prompt } from "@oh-my-pi/pi-utils";
import checkpointDescription from "../prompts/tools/checkpoint.md" with { type: "text" };
import rewindDescription from "../prompts/tools/rewind.md" with { type: "text" };
import type { ToolSession } from ".";
import type { OutputMeta } from "./output-meta-format";
import { ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";

export interface CheckpointState {
	/** Number of in-memory messages at checkpoint (AFTER checkpoint tool result is appended) */
	checkpointMessageCount: number;
	/** Session entry ID at checkpoint (for session tree branching) */
	checkpointEntryId: string | null;
	startedAt: string;
}

export interface CompletedRewindState {
	/** Report retained after a successful rewind. */
	report: string;
	/** Timestamp for the checkpoint that was rewound. */
	startedAt: string;
	rewoundAt: string;
}

const checkpointSchema = type({ goal: type("string").describe("investigation goal") });
const rewindSchema = type({ report: type("string").describe("investigation findings") });

interface CheckpointToolDetails {
	goal: string;
	startedAt: string;
	meta?: OutputMeta;
}

interface RewindToolDetails {
	report: string;
	rewound: boolean;
	meta?: OutputMeta;
}

export class CheckpointTool implements AgentTool<typeof checkpointSchema, CheckpointToolDetails> {
	readonly name = "checkpoint";
	readonly approval = "read" as const;
	readonly label = "Checkpoint";
	readonly summary = "Mark a conversation checkpoint before exploratory work; rewind keeps only its report";
	readonly description = prompt.render(checkpointDescription);
	readonly parameters = checkpointSchema;
	readonly strict = true;
	readonly loadMode = "discoverable";
	readonly intent = (args: Partial<typeof checkpointSchema.infer>) =>
		args.goal ? `checkpointing: ${args.goal}` : "checkpointing";
	readonly #session: ToolSession;

	constructor(session: ToolSession) {
		this.#session = session;
	}

	static createIf(session: ToolSession): CheckpointTool | null {
		return new CheckpointTool(session);
	}

	async execute(
		_toolCallId: string,
		params: typeof checkpointSchema.infer,
	): Promise<AgentToolResult<CheckpointToolDetails>> {
		if (this.#session.getCheckpointState?.()) throw new ToolError("Checkpoint already active.");
		return toolResult<CheckpointToolDetails>({ goal: params.goal, startedAt: new Date().toISOString() })
			.text(`Checkpoint: ${params.goal}\nFinish exploration and formulate findings.`)
			.done();
	}
}

export class RewindTool implements AgentTool<typeof rewindSchema, RewindToolDetails> {
	readonly name = "rewind";
	readonly approval = "read" as const;
	readonly label = "Rewind";
	readonly summary = "Rewind to a previously created checkpoint";
	readonly description = prompt.render(rewindDescription);
	readonly parameters = rewindSchema;
	readonly strict = true;
	readonly loadMode = "discoverable";
	readonly intent = (): string => "rewinding";
	readonly #session: ToolSession;

	constructor(session: ToolSession) {
		this.#session = session;
	}

	static createIf(session: ToolSession): RewindTool | null {
		return new RewindTool(session);
	}

	async execute(_toolCallId: string, params: typeof rewindSchema.infer): Promise<AgentToolResult<RewindToolDetails>> {
		if (!this.#session.getCheckpointState?.()) {
			throw new ToolError(
				this.#session.getLastCompletedRewind?.()
					? "Checkpoint already completed; continue from the retained rewind report instead of calling rewind again."
					: "No active checkpoint. Create a checkpoint before calling rewind.",
			);
		}
		const report = params.report.trim();
		if (report.length === 0) throw new ToolError("Report cannot be empty.");
		return toolResult<RewindToolDetails>({ report, rewound: true })
			.text("Rewind requested.\nReport captured for context replacement.")
			.done();
	}
}
