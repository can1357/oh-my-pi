/**
 * Which earlier tool calls of one assistant message a call must wait for.
 *
 * The calls of a message start together. A call whose result depends on an earlier call's effect (a test run after
 * an edit, a read after a shell command) waits for it; independent calls never wait. {@link effectWaitsFor} is that
 * rule, by what each call does ({@link ToolEffect}):
 *
 * | later \ earlier | read | write | exec |
 * | --------------- | ---- | ----- | ---- |
 * | read            |      | ✓     | ✓    |
 * | write           | ✓    | ✓     | ✓    |
 * | exec            |      | ✓     |      |
 *
 * A write follows everything before it and everything after it follows the write. A read follows the earlier
 * commands that may change what it reads. Commands (shell commands, kernel cells) run beside each other and beside
 * earlier reads, so a read between two commands never chains the second behind the first.
 */

/**
 * What a tool call does: `read` observes files, `write` changes them, `exec` runs opaque code that may do either.
 * The same levels as approval tiers.
 */
export type ToolEffect = "read" | "write" | "exec";

/** Whether a call doing `later` waits for an earlier call of its batch doing `earlier`. */
export function effectWaitsFor(later: ToolEffect, earlier: ToolEffect): boolean {
	return later === "write" || earlier === "write" || (later === "read" && earlier === "exec");
}
