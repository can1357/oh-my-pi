import { assertExtensionEntryType } from "./reserved-entries";
import type { SessionManager } from "./session-manager";

/** `message` marked as an extension's when it is of a kind the tool guard could take for the user's request. */
function marked<T extends { role: string }>(message: T): T {
	return message.role === "user" || message.role === "custom" ? { ...message, fromExtension: true } : message;
}

/**
 * `manager` as an extension's `newSession` setup gets it: the messages written through it are marked as an
 * extension's, and entry types only the harness records are rejected. Everything else is `manager` itself. The mark
 * belongs to this object, so what the user or the harness writes to `manager` while the setup runs stays theirs.
 */
export function extensionSessionManager(manager: SessionManager): SessionManager {
	const writes: Pick<
		SessionManager,
		| "appendMessage"
		| "appendMessageToBranch"
		| "appendCustomMessageEntry"
		| "appendCustomEntry"
		| "appendCustomEntryToBranch"
	> = {
		appendMessage: message => manager.appendMessage(marked(message)),
		appendMessageToBranch: (message, parentId, options) =>
			manager.appendMessageToBranch(marked(message), parentId, options),
		appendCustomMessageEntry: (type, content, display, details, attribution, timestamp, exclude, prelude) =>
			manager.appendCustomMessageEntry(
				type,
				content,
				display,
				details,
				attribution,
				timestamp,
				exclude,
				prelude,
				true,
			),
		appendCustomEntry: (customType, data) => {
			assertExtensionEntryType(customType);
			return manager.appendCustomEntry(customType, data);
		},
		appendCustomEntryToBranch: (customType, data, parentId) => {
			assertExtensionEntryType(customType);
			return manager.appendCustomEntryToBranch(customType, data, parentId);
		},
	};
	return new Proxy(manager, {
		get(target, property) {
			if (Object.hasOwn(writes, property)) return Reflect.get(writes, property);
			// The manager's private fields exist only on the manager, so its methods and getters run on it.
			const value: unknown = Reflect.get(target, property, target);
			return typeof value === "function" && property !== "constructor" ? value.bind(target) : value;
		},
		set: (target, property, value) => Reflect.set(target, property, value, target),
	});
}
