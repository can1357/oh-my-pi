import { isCatalogEndpointUrl } from "@oh-my-pi/pi-catalog/compat/catalog-endpoint";
import { reachesOfficialEndpoint } from "../providers/anthropic-state";
import type { AssistantMessage, Model } from "../types";

/**
 * Whether `model` sends Responses `additional_tools` items: the OpenAI Responses API on a host the
 * catalog verified passes them through (`supports-additional-tools`), reached at that host's own
 * endpoint. Codex never carries: its persistent prompt cache folds tool changes into the head.
 * A proxy on a custom `baseUrl` could drop the item with a 200 and hide the tool, which no
 * rejection latch would notice.
 */
export function sendsAdditionalTools(model: Model): boolean {
	const compat = model.compat as { supportsAdditionalTools?: boolean } | undefined;
	return (
		model.api === "openai-responses" &&
		compat?.supportsAdditionalTools === true &&
		// No `baseUrl` sends to the provider's own default endpoint.
		(!model.baseUrl || isCatalogEndpointUrl(model, model.baseUrl))
	);
}

/**
 * Whether `model` sends Anthropic's `tool_addition`/`tool_removal` blocks: its rules allow them, and the request
 * reaches the official endpoint or the provider's own catalog host, or its configuration vouches for the endpoint.
 * Any other endpoint may refuse the block, or drop it with a 200 and leave the model with the old tools.
 * A `pi-native` client's `baseUrl` is its gateway, which makes this check itself against the real upstream.
 */
export function sendsAnthropicToolChanges(model: Model): boolean {
	const compat = model.compat as { supportsMidConversationToolChanges?: boolean } | undefined;
	if (compat?.supportsMidConversationToolChanges !== true) return false;
	if (model.transport === "pi-native") return true;
	const configured = model.compatConfig as { supportsMidConversationToolChanges?: boolean } | undefined;
	return (
		configured?.supportsMidConversationToolChanges === true ||
		reachesOfficialEndpoint(model) ||
		// `ANTHROPIC_BASE_URL` can reroute the `anthropic` provider away from its `baseUrl`.
		(model.provider !== "anthropic" && isCatalogEndpointUrl(model, model.baseUrl))
	);
}

/**
 * Whether `model`'s provider keeps its declared tools byte-stable and carries tool changes after
 * the cached prefix: Anthropic mid-conversation tool controls, or OpenAI Responses
 * `additional_tools` items.
 */
export function carriesToolChanges(model: Model): boolean {
	return sendsAnthropicToolChanges(model) || sendsAdditionalTools(model);
}

/**
 * The catalog's `tool-redefinition` for `model` where it carries tool changes and the request reaches the
 * provider's own endpoint: a proxy could drop the new definition with a 200 and leave the model on the old
 * one, which no rejection latch would notice. Configuring a proxy to take tool changes
 * ({@link sendsAnthropicToolChanges}) vouches for references only, not for definitions.
 */
export function toolRedefinition(model: Model): "any" | "added" | undefined {
	if (!carriesToolChanges(model)) return undefined;
	const ownEndpoint =
		// `ANTHROPIC_BASE_URL` or Foundry can reroute the `anthropic` provider away from its `baseUrl`.
		model.provider === "anthropic"
			? reachesOfficialEndpoint(model)
			: !model.baseUrl || isCatalogEndpointUrl(model, model.baseUrl);
	if (!ownEndpoint) return undefined;
	return (model.compat as { toolRedefinition?: "any" | "added" } | undefined)?.toolRedefinition;
}

/**
 * Which tools a carried change may redefine (new schema or description under the same name) for
 * `model` over a transcript ({@link toolRedefinition}). The others keep their definition until the
 * head folds.
 */
export function redefinableTools(model: Model, messages: readonly object[]): (name: string) => boolean {
	const scope = toolRedefinition(model);
	if (scope !== "added") return () => scope === "any";
	for (let index = messages.length - 1; index >= 0; index--) {
		const { responsesToolControls } = messages[index] as Partial<AssistantMessage>;
		if (responsesToolControls) return name => !responsesToolControls.declared.includes(name);
	}
	return () => true;
}
