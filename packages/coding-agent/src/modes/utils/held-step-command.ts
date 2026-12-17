import { AsyncLocalStorage } from "node:async_hooks";

/** Set inside the async chain of the command a held `=>` list step runs. */
const heldStepCommand = new AsyncLocalStorage<true>();

/** Run the command of a held `=>` list step; a session reset it makes keeps the rest of the list. */
export function runHeldStepCommand<T>(run: () => Promise<T>): Promise<T> {
	return heldStepCommand.run(true, run);
}

/** Whether the caller runs inside a held step's command, not beside it (a reset the user makes meanwhile). */
export function inHeldStepCommand(): boolean {
	return heldStepCommand.getStore() === true;
}
