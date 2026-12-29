import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, ToolTier } from "@oh-my-pi/pi-agent-core";
import type { ToolSession } from "../tools";
import { pinCallContext } from "../tools/context";
import { withBridgeTimeoutPause } from "./bridge-timeout";
import type { JsStatusEvent } from "./js/shared/types";

/** The guard reads a tool's name, description and arguments; a host call has no parameter schema to show it. */
const HOST_CALL_PARAMETERS = type("unknown");

/** A call an eval cell makes to the host outside the tool registry. */
export interface EvalHostCall extends Pick<AgentTool, "name" | "description"> {
	tier: ToolTier;
	/** The arguments that run. */
	args: unknown;
	/** The arguments as the judge is shown them, configured secrets masked. */
	shownArgs: unknown;
}

/** Has the calling agent's tool guard screen a host call; throws its refusal. */
export async function guardEvalHostCall(
	call: EvalHostCall,
	context: AgentToolContext | undefined,
	parentToolCallId: string | undefined,
	signal: AbortSignal | undefined,
): Promise<void> {
	const refusal = await context?.toolGuard?.check(
		{
			name: call.name,
			label: call.name,
			get description() {
				return call.description;
			},
			parameters: HOST_CALL_PARAMETERS,
			approval: call.tier,
			execute: async () => {
				throw new Error(`Eval host call "${call.name}" runs outside the tool registry.`);
			},
		},
		call.args,
		call.tier,
		signal,
		undefined,
		call.shownArgs,
		parentToolCallId,
	);
	if (refusal !== undefined) throw new Error(refusal);
}

export interface EvalSpawnOptions {
	session: ToolSession;
	/** The `eval` call whose cell starts the subagent. */
	parentToolCallId?: string;
	signal?: AbortSignal;
	emitStatus?: (event: JsStatusEvent) => void;
}

/**
 * Has the tool guard judge what a cell hands a subagent, as it does a `task` call: the judgment of the cell covers its
 * source, not the text its variables hold here.
 */
export async function guardEvalSpawn(
	name: string,
	description: string,
	args: Record<string, unknown>,
	{ session, parentToolCallId, signal, emitStatus }: EvalSpawnOptions,
): Promise<void> {
	const context = session.getToolContext?.();
	if (!context?.toolGuard) return;
	const checkContext = pinCallContext(context.sessionManager, () => session.cwd);
	const shownArgs = context.toolSecrets?.sanitizeArguments(args, name) ?? args;
	await withBridgeTimeoutPause(emitStatus, () =>
		guardEvalHostCall({ name, description, tier: "exec", args, shownArgs }, context, parentToolCallId, signal),
	);
	// The judge took time: what it allowed in one session or directory never runs in another.
	checkContext();
}
