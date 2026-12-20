/** Run a build command in `cwd` with inherited stdio and throw on non-zero exit. */
export async function runCommand(command: readonly string[], cwd: string): Promise<void> {
	const proc = Bun.spawn([...command], {
		cwd,
		stdout: "inherit",
		stderr: "inherit",
	});
	const exitCode = await proc.exited;
	if (exitCode !== 0) {
		throw new Error(`Command failed with exit code ${exitCode}: ${command.join(" ")}`);
	}
}
