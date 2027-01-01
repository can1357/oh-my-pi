import type { Context, Message, Model, Tool } from "@oh-my-pi/pi-ai";
import { sendsAdditionalTools } from "@oh-my-pi/pi-ai/utils/tool-carry";

/**
 * Last wire definition this Agent sent for each tool name, so a provider that keeps
 * withdrawn tools declared (Anthropic `tool_removal`) can re-declare them byte-identically.
 * Used by prepareProviderCall and Agent.buildSideRequestContext.
 */
export class SentToolDefinitions {
	#byName = new Map<string, Tool>();

	/** Remember the definitions a request is about to send. */
	record(tools: readonly Tool[]): void {
		for (const tool of tools) this.#byName.set(tool.name, tool);
	}

	/**
	 * A detached copy: an Agent that replays another's request history declares the same withdrawn tools. `keep`
	 * leaves out a definition the copy must never declare.
	 */
	copy(keep: (name: string) => boolean = () => true): SentToolDefinitions {
		const copy = new SentToolDefinitions();
		copy.record([...this.#byName.values()].filter(tool => keep(tool.name)));
		return copy;
	}

	/**
	 * `context` for `model` with {@link Context.inactiveTools} set to the definitions for names the latest
	 * `requestControls.tools.declared` in its messages holds that are not in its `tools`; cleared when
	 * there are none or the request declares no tools. A declared name takes its `standby` definition,
	 * which the model's own head holds, before the one sent last, which may have gone to another model;
	 * names with neither are skipped, and the provider drops them from the declaration. Before any
	 * request declared tools, `standby` (minus active names) stands in, so the first declaration
	 * already holds tools that may activate later. It also does for a model that takes `additional_tools`:
	 * that provider picks the names its own record holds, which a `requestControls` record says nothing about.
	 */
	withInactiveTools(context: Context, model: Model, standby?: readonly Tool[]): Context {
		const inactiveTools = context.tools?.length
			? this.#inactiveFor(sendsAdditionalTools(model) ? [] : context.messages, context.tools, standby)
			: undefined;
		if (!inactiveTools && !context.inactiveTools) return context;
		return { ...context, inactiveTools };
	}

	#inactiveFor(messages: readonly Message[], active: readonly Tool[], standby?: readonly Tool[]): Tool[] | undefined {
		let declared: readonly string[] | undefined;
		for (let index = messages.length - 1; index >= 0; index--) {
			const message = messages[index];
			if (message?.role === "assistant" && message.requestControls?.tools) {
				declared = message.requestControls.tools.declared;
				break;
			}
		}
		const activeNames = new Set(active.map(tool => tool.name));
		const inactive: Tool[] = [];
		if (declared) {
			for (const name of declared) {
				if (activeNames.has(name)) continue;
				const tool = standby?.find(candidate => candidate.name === name) ?? this.#byName.get(name);
				if (tool) inactive.push(tool);
			}
		} else if (standby) {
			for (const tool of standby) {
				if (!activeNames.has(tool.name)) inactive.push(tool);
			}
		}
		return inactive.length > 0 ? inactive : undefined;
	}
}
