/** Runs git in `cwd` with `input` on stdin; a failing command throws. */
async function gitWithInput(cwd: string, input: Uint8Array, ...args: string[]): Promise<string> {
	const proc = Bun.spawn(["git", ...args], { cwd, stdin: input, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (code !== 0) throw new Error(`git ${args.join(" ")} failed (${code}): ${stderr || stdout}`);
	return stdout;
}

/**
 * Leaves one more path unresolved in the index of the repository at `cwd`: stages 1 to 3 under the raw byte
 * `name`, each holding a different blob. The name need not be valid UTF-8. An index can name such a path
 * (a worktree on most filesystems cannot hold the file), which is how a checkout comes to have unresolved
 * paths that `merge://` cannot address.
 */
export async function addUnmergedPath(cwd: string, name: Uint8Array): Promise<void> {
	const records: Uint8Array[] = [];
	for (const [index, side] of ["base", "ours", "theirs"].entries()) {
		const blob = (await gitWithInput(cwd, Buffer.from(`${side}\n`), "hash-object", "-w", "--stdin")).trim();
		records.push(Buffer.concat([Buffer.from(`100644 ${blob} ${index + 1}\t`), name, Buffer.from("\n")]));
	}
	await gitWithInput(cwd, Buffer.concat(records), "update-index", "--index-info");
}
