import { stableStringifyJson } from "@oh-my-pi/pi-utils";
import type { Context, Tool } from "../types";
import { comparableToolSchema, toolWireSchema } from "./schema";

/** What an earlier request in the transcript changed after its history, as recorded on its response. */
export interface ToolTurn {
	/** Where the change was sent: before `context.messages[index]`. */
	index: number;
	/** Every tool offered from there on. */
	active?: readonly string[];
	/** Tools offered on top of the ones before, when the provider never withdraws any. */
	added?: readonly string[];
	/** Definitions sent by value, as sent. */
	redefined?: readonly Tool[];
}

/** One change to send before `context.messages[index]`. */
export interface ToolStep {
	index: number;
	/** Tools no longer offered, in the order they were offered. */
	removed: string[];
	/** Tools offered from here on; one with a `definition` is defined by value, replacing any earlier one. */
	added: { name: string; definition?: Tool }[];
}

export interface ToolChangePlan {
	/** Replayed changes, then this request's own, in message order. */
	steps: ToolStep[];
	/** The definitions this request sends by value, for its record. */
	redefined: Tool[] | undefined;
}

/**
 * The definition to declare for each name `context` knows. A redefined tool that `superseded` accepts
 * keeps the definition the transcript declared it with.
 */
export function declaredToolDefinitions(context: Context, superseded: (name: string) => boolean): Map<string, Tool> {
	const definitions = new Map<string, Tool>();
	for (const tool of context.inactiveTools ?? []) {
		if (!definitions.has(tool.name)) definitions.set(tool.name, tool);
	}
	for (const tool of context.tools ?? []) definitions.set(tool.name, tool);
	for (const tool of context.supersededTools ?? []) if (superseded(tool.name)) definitions.set(tool.name, tool);
	return definitions;
}

/** Whether two definitions of a tool say the same: schemas are compared as {@link comparableToolSchema}. */
export function sameToolDefinition(left: Tool, right: Tool): boolean {
	if (left === right) return true;
	const { parameters: leftParameters, ...leftRest } = left;
	const { parameters: rightParameters, ...rightRest } = right;
	return (
		stableStringifyJson(leftRest) === stableStringifyJson(rightRest) &&
		(leftParameters === rightParameters || comparableToolSchema(left) === comparableToolSchema(right))
	);
}

/**
 * Plan how a request brings the model from the tools its prefix declares to the live ones without
 * touching that prefix: replay what earlier requests sent, then send what still differs. The chain
 * starts from the declaration, so a rewritten history converges on the live tools.
 */
export function planToolChanges(options: {
	/** Definitions the prefix declares, by name. */
	definitions: ReadonlyMap<string, Tool>;
	/** Names the declaration itself offers. */
	offered: readonly string[];
	turns: readonly ToolTurn[];
	/** Whether a definition may be sent by value. */
	redefines: boolean;
	/** Names whose current definition is unknown (restored by opaque history): defined again when live. */
	unknown?: ReadonlySet<string>;
	/** This request's live tools; omitted when it only replays. */
	live?: { index: number; tools: readonly Tool[]; withdraws: boolean };
}): ToolChangePlan {
	const { definitions, redefines, live } = options;
	/** The definition the model was last given for each name. */
	const told = new Map(definitions);
	const byValue = new Set<string>();
	if (redefines) {
		for (const name of options.unknown ?? []) {
			told.delete(name);
			byValue.add(name);
		}
	}
	const steps: ToolStep[] = [];
	let offered = new Set(options.offered);
	const advance = (index: number, next: Set<string>, redefined: readonly Tool[]): void => {
		const values = new Map(redefined.map(tool => [tool.name, tool]));
		for (const tool of redefined) {
			told.set(tool.name, tool);
			byValue.add(tool.name);
		}
		const removed = [...offered].filter(name => !next.has(name) && (definitions.has(name) || byValue.has(name)));
		const added: ToolStep["added"] = [];
		for (const name of next) {
			const definition = values.get(name);
			if (definition) added.push({ name, definition });
			else if (!offered.has(name) && definitions.has(name)) added.push({ name });
		}
		if (removed.length > 0 || added.length > 0) steps.push({ index, removed, added });
		offered = next;
	};
	for (const turn of options.turns) {
		const redefined = (redefines && turn.redefined) || [];
		// A tool can be new and defined by value at once: it changed again before a request first sent it.
		const next = turn.active ?? [...offered, ...(turn.added ?? []), ...redefined.map(tool => tool.name)];
		advance(turn.index, new Set(next), redefined);
	}
	if (!live) return { steps, redefined: undefined };

	const redefined: Tool[] = [];
	if (redefines) {
		for (const tool of live.tools) {
			// A withdrawn tool comes back by value: a reference would leave which definition it means open.
			const known = byValue.has(tool.name) && !offered.has(tool.name) ? undefined : told.get(tool.name);
			if (known === tool) continue;
			if (known && sameToolDefinition(known, tool)) continue;
			// Kept with a plain JSON schema: a replayed definition comes back from a session file.
			redefined.push({ ...tool, parameters: toolWireSchema(tool) });
		}
	}
	const names = live.tools.map(tool => tool.name);
	advance(live.index, new Set(live.withdraws ? names : [...offered, ...names]), redefined);
	return { steps, redefined: redefined.length > 0 ? redefined : undefined };
}
