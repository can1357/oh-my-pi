import { type Accessor, signal } from "@oh-my-pi/pi-tui";
import type { InputEvent } from "@oh-my-pi/pi-tui/driver/index";

/**
 * A key that queued the draft approves only after resting this long. Most terminals report a held key as plain
 * presses, the first after the system's initial repeat delay: 660 ms by default on X11, up to 1.8 s on macOS.
 */
const QUEUE_REST_MS = 2_000;

/**
 * The key that queued the last message, until it has gone {@link QUEUE_REST_MS} without a press or the user did
 * anything else. Held down or pressed twice, it meets an empty composer next, where it could approve a tool call.
 * The composer keeps it, so it also covers an approval prompt that opens after the message was queued.
 */
export class QueueKeyRest {
	readonly #key = signal<string | undefined>(undefined);
	#timer: Timer | undefined;

	/** The resting key's canonical id (reactive). */
	readonly key: Accessor<string | undefined> = () => this.#key();

	/** Rest `key`, from now. */
	start(key: string): void {
		clearTimeout(this.#timer);
		this.#timer = setTimeout(() => this.#key.set(undefined), QUEUE_REST_MS);
		this.#timer.unref();
		this.#key.set(key);
	}

	end(): void {
		clearTimeout(this.#timer);
		this.#key.set(undefined);
	}

	/** Follow one input event: another press of the key restarts its rest, any other key, a paste or a click ends it. */
	observe(event: InputEvent, queues: boolean): void {
		if (event.type === "key") {
			const { id, kind } = event.key;
			if (kind === "release") return;
			// A reported repeat of a queue key is a held key, however late it starts.
			if (id === this.#key.peek() || (queues && kind === "repeat")) this.start(id);
			else this.end();
		} else if (
			event.type === "paste" ||
			(event.type === "mouse" && event.mouse.action === "press" && !event.mouse.button.startsWith("wheel"))
		)
			this.end();
	}
}
