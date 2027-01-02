import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";

/** Whether the model wrote or did anything in `message` beyond thinking. */
function hasOutput(message: AssistantMessage): boolean {
	return message.content.some(block => {
		if (block.type === "thinking" || block.type === "redactedThinking") return false;
		return block.type !== "text" || /\S/.test(block.text);
	});
}

/**
 * Assigns the ACP `messageId` of assistant messages, for live turns and `session/load` alike.
 *
 * Each message gets its own id, except one that carries on a reply whose stream dropped
 * (`retryRecovery.status: "continued"`): it takes the id of that reply, so a client appends to the
 * sentence, table or code block that was cut. Failed or thinking-only attempts in between do not
 * end the reply; a message the client shows from someone else does.
 */
export class AcpMessageIds {
	#current: string | undefined;
	#continued: string | undefined;

	/** The id for the assistant message that starts now. */
	next(): string {
		this.#current = this.#continued ?? crypto.randomUUID();
		return this.#current;
	}

	/**
	 * Records a message of the conversation, in order; an assistant message after its {@link next}.
	 * Live, a dropped reply is marked only once its loop pauses, so record it again then.
	 */
	record(message: AgentMessage): void {
		switch (message.role) {
			case "assistant":
				if (message.retryRecovery?.status === "continued") this.#continued = this.#current;
				else if (hasOutput(message)) this.#continued = undefined;
				break;
			case "user":
				this.#continued = undefined;
				break;
			case "custom":
			case "hookMessage":
				if (message.display) this.#continued = undefined;
				break;
		}
	}
}
