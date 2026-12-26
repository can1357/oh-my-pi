import { isCatalogEndpointUrl } from "@oh-my-pi/pi-catalog/compat/catalog-endpoint";
import type { AssistantMessage, Model, ResponsesToolControls } from "../types";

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
 * Whether `model`'s provider keeps its declared tools byte-stable and carries tool changes after
 * the cached prefix: Anthropic mid-conversation tool controls, or OpenAI Responses
 * `additional_tools` items.
 */
export function carriesToolChanges(model: Model): boolean {
	const compat = model.compat as { supportsMidConversationToolChanges?: boolean } | undefined;
	return compat?.supportsMidConversationToolChanges === true || sendsAdditionalTools(model);
}

/**
 * The catalog's `tool-redefinition` for `model` where it carries tool changes, at the provider's own
 * endpoint: a proxy could drop the new definition with a 200 and leave the model on the old one,
 * which no rejection latch would notice.
 */
export function toolRedefinition(model: Model): "any" | "added" | undefined {
	if (!carriesToolChanges(model) || (model.baseUrl && !isCatalogEndpointUrl(model, model.baseUrl))) return undefined;
	return (model.compat as { toolRedefinition?: "any" | "added" } | undefined)?.toolRedefinition;
}

/**
 * What the request answered by `message` declared, when `model` answered it. Another model's record
 * says nothing about what `model` was sent: each keeps its own declaration and cache.
 */
export function responsesToolControlsOf(message: object, model: Model): ResponsesToolControls | undefined {
	const reply = message as Partial<AssistantMessage>;
	return reply.provider === model.provider && reply.model === model.id ? reply.responsesToolControls : undefined;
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
		const controls = responsesToolControlsOf(messages[index]!, model);
		if (controls) return name => !controls.declared.includes(name);
	}
	// Without a record, the model's first request declares every tool at the start; its reply may still be due.
	return () => false;
}
