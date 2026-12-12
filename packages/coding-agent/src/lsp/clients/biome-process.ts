import { Process } from "@oh-my-pi/pi-natives";
import { ptree } from "@oh-my-pi/pi-utils";

/** The diagnostic slot stays occupied until `exited`, even after a caller's budget. */
export class BiomeCleanupError extends Error {
	constructor(readonly exited: Promise<void>) {
		super("Biome diagnostics incomplete: native process tree cleanup is still pending");
	}
}

/** Run the CLI and join native descendants, not merely the package-manager wrapper. */
export async function runBiome(
	args: string[],
	cwd: string,
	command: string,
	signal?: AbortSignal,
): Promise<ptree.ExecResult> {
	signal?.throwIfAborted();
	const controller = new AbortController();
	using child = ptree.spawn([command, ...args], { cwd, detached: true, subreaper: true, signal: controller.signal });
	let initialRoot: Process | null = null;
	try {
		initialRoot = Process.fromPid(child.pid);
	} catch {
		// Re-check on abort if tree exit needs explicit observation.
	}
	let finished = false;
	let timer: NodeJS.Timeout | undefined;
	const { promise: overdue, resolve: markOverdue } = Promise.withResolvers<"overdue">();
	const observed: Process[] = [];
	let observationFailed = false;
	const abort = () => {
		if (finished) return;
		// Pin identities before signalling a wrapper that can exit immediately.
		// Linux's subreaper also retains descendants that detach during cleanup.
		try {
			const root = initialRoot ?? Process.fromPid(child.pid);
			if (root) {
				const seen = new Set<number>();
				const push = (handle: Process) => {
					if (seen.has(handle.pid)) return;
					seen.add(handle.pid);
					observed.push(handle);
				};
				push(root);
				for (let i = 0; i < observed.length; i++) {
					for (const descendant of observed[i]!.children()) push(descendant);
				}
			} else if (child.exitCode === null) {
				observationFailed = true;
			}
		} catch {
			observationFailed = true;
		}
		controller.abort(signal?.reason);
		// Reuse ptree escalation and adopted-child sweeps, without a polite grace.
		child.kill(undefined, -1);
		timer = setTimeout(() => markOverdue("overdue"), 4_500);
	};
	signal?.addEventListener("abort", abort, { once: true });
	const result = child.wait({ allowNonZero: true, allowAbort: true });
	const exited = result.then(async () => {
		const exits = await Promise.all(observed.map(handle => handle.waitForExit()));
		if (observationFailed || exits.some(done => !done)) {
			throw new Error("Biome native process tree exit could not be observed");
		}
	});
	// The scheduler observes this promise too if the cleanup deadline wins.
	exited.catch(() => {});
	try {
		const outcome = await Promise.race([exited.then(() => "exited" as const), overdue]);
		if (outcome === "overdue") throw new BiomeCleanupError(exited);
		const report = await result;
		if (report.exitError?.aborted || signal?.aborted) throw signal?.reason ?? report.exitError;
		return report;
	} catch (error) {
		if (observationFailed) throw new BiomeCleanupError(exited);
		throw error;
	} finally {
		finished = true;
		signal?.removeEventListener("abort", abort);
		clearTimeout(timer);
	}
}
