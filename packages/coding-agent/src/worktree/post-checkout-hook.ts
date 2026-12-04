import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { $which } from "@oh-my-pi/pi-utils";
import { sanitizeDisplayLines } from "../utils/render-utils";

/** Bytes kept from the end of each of the hook's output streams, where its last line is searched. */
const HOOK_OUTPUT_TAIL_BYTES = 4096;

/**
 * Runs the `post-checkout` hook of a new linked worktree with the arguments `git worktree add`
 * gives it, from `hooksDir` when given. Resolves to why the hook failed (`post-checkout hook exited with N: <last output line>`
 * or `post-checkout hook could not run: <message>`), or `undefined` when it succeeded, there is no
 * hook, or no `git` executable exists to run one. Never rejects.
 */
export async function runNewWorktreeHook(
	worktreePath: string,
	head: string,
	hooksDir?: string,
): Promise<string | undefined> {
	if (!$which("git")) return undefined;
	try {
		const hook = await vcs.runPostCheckoutHook(worktreePath, head, {
			hooksDir,
			outputTailBytes: HOOK_OUTPUT_TAIL_BYTES,
		});
		if (hook.exitCode === 0) return undefined;
		// `git hook run` sends the hook's stdout to stderr; the fallback for git older than 2.36 keeps
		// them apart, and stderr's last line wins.
		const tails = [hook.stdout, hook.stderr].map(bytes => new TextDecoder().decode(bytes));
		const lastLine = sanitizeDisplayLines(tails.join("\n"))
			.map(line => line.trim())
			.findLast(Boolean);
		return `post-checkout hook exited with ${hook.exitCode}${lastLine ? `: ${lastLine}` : ""}`;
	} catch (error) {
		return `post-checkout hook could not run: ${error instanceof Error ? error.message : String(error)}`;
	}
}
