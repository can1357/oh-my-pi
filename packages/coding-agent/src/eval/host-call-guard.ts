import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, ToolTier } from "@oh-my-pi/pi-agent-core";
import type { ToolSession } from "../tools";
import { pinCallContext, type ToolCallOrigin } from "../tools/context";
import { withBridgeTimeoutPause } from "./bridge-timeout";
import type { JsStatusEvent } from "./js/shared/types";

/** The guard reads a tool's name, description and arguments; a host call has no parameter schema to show it. */
const HOST_CALL_PARAMETERS = type("unknown");

/** A call an eval cell makes to the host outside the tool registry. */
export interface EvalHostCall extends Pick<AgentTool, "name" | "description"> {
	toolCallId: string;
	tier: ToolTier;
	/** The arguments that run. */
	args: unknown;
	/** The arguments as the judge is shown them, configured secrets masked. */
	shownArgs: unknown;
}

/**
 * Has the calling agent's tool guard screen a host call; throws its refusal. Rule gates are not asked: they judge the
 * cell, which a host call is part of.
 */
export async function guardEvalHostCall(
	call: EvalHostCall,
	context: AgentToolContext | undefined,
	origin: ToolCallOrigin | undefined,
	signal: AbortSignal | undefined,
): Promise<void> {
	const refusal = await context?.toolGuard?.check(
		{
			toolCallId: call.toolCallId,
			tool: {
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
			args: call.args,
			judgmentArgs: call.shownArgs,
			tier: call.tier,
			batchId: origin?.batchId,
			callers: origin?.callers,
			ungated: true,
		},
		signal,
	);
	if (refusal !== undefined) throw new Error(refusal);
}

export interface EvalSpawnOptions {
	session: ToolSession;
	/** Where the calls the cell makes come from. */
	origin?: ToolCallOrigin;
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
	{ session, origin, signal, emitStatus }: EvalSpawnOptions,
): Promise<void> {
	const context = session.getToolContext?.();
	if (!context?.toolGuard) return;
	const checkContext = pinCallContext(context.sessionManager, () => session.cwd);
	const shownArgs = context.toolSecrets?.sanitizeArguments(args, name) ?? args;
	const toolCallId = `${name}-${crypto.randomUUID()}`;
	await withBridgeTimeoutPause(emitStatus, () =>
		guardEvalHostCall({ toolCallId, name, description, tier: "exec", args, shownArgs }, context, origin, signal),
	);
	// The judge took time: what it allowed in one session or directory never runs in another.
	checkContext();
}
