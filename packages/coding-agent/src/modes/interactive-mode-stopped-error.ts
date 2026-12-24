/** `InteractiveMode.init()`'s rejection once `stop()` ends the mode: its startup was cancelled, not failed. */
export class InteractiveModeStoppedError extends Error {
	constructor() {
		super("interactive mode stopped");
		this.name = "InteractiveModeStoppedError";
	}
}
