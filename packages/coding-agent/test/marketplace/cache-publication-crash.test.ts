import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";
import {
	control,
	controlCommand,
	extensionSource,
	fixturePaths,
	type LoadReceipt,
	marketplace,
	type Mode,
	newCommand,
	oldCommand,
	plugin,
	type Publication,
	type PublicationPhase,
	version,
	workerArg,
	type WriteReceipt,
} from "../fixtures/cache-publication-worker";

const CHILD_TIMEOUT_MS = 45_000;
const worker = path.join(import.meta.dir, "..", "fixtures", "cache-publication-worker.ts");
const bunConfig = path.resolve(import.meta.dir, "../../../../bunfig.toml");

async function createFixture(arm: string): Promise<void> {
	const { home, project, catalog } = fixturePaths(arm);
	await fs.mkdir(home, { recursive: true });
	await fs.mkdir(project);
	await fs.mkdir(path.join(arm, "tmp"));
	const entries = [];
	for (const [name, command] of [
		[plugin, oldCommand],
		[control, controlCommand],
	] as const) {
		const dir = path.join(catalog, "plugins", name);
		await Bun.write(
			path.join(dir, "package.json"),
			JSON.stringify({ name, version, omp: { extensions: ["./extension.ts"] } }),
		);
		await Bun.write(path.join(dir, "extension.ts"), extensionSource(command));
		entries.push({ name, version, source: `./plugins/${name}` });
	}
	await Bun.write(
		path.join(catalog, ".omp-plugin", "marketplace.json"),
		JSON.stringify({ name: marketplace, owner: { name: "Test" }, plugins: entries }),
	);
}

function spawnWorker(
	arm: string,
	mode: Mode,
	receipt: string,
	writer?: { installedPath: string; phase: PublicationPhase; ipc: (message: unknown) => void },
) {
	const { home, project } = fixturePaths(arm);
	const env = {
		HOME: home,
		TMPDIR: path.join(arm, "tmp"),
		PATH: process.env.PATH,
		TERM: "dumb",
		// All children run the same source; only the transpiled modules are reusable.
		BUN_RUNTIME_TRANSPILER_CACHE_PATH: path.join(path.dirname(arm), "bun-transpiler"),
	};
	const child = Bun.spawn(
		[
			process.execPath,
			`--config=${bunConfig}`,
			"--no-env-file",
			"run",
			worker,
			workerArg,
			mode,
			arm,
			receipt,
			writer?.installedPath ?? "",
			writer?.phase ?? "",
		],
		{
			cwd: project,
			env,
			stdin: "ignore",
			stdout: "ignore",
			stderr: "pipe",
			ipc: writer?.ipc,
		},
	);
	let timedOut = false;
	// This only reaps a wedged OS child; normal execution waits for IPC and exit, not a delay.
	const watchdog = setTimeout(() => {
		if (child.exitCode === null && child.signalCode === null) {
			timedOut = true;
			child.kill("SIGKILL");
		}
	}, CHILD_TIMEOUT_MS);
	const stderr = new Response(child.stderr).text();
	const done = child.exited.then(async code => ({ code, timedOut, stderr: await stderr }));
	return {
		child,
		done,
		async close() {
			clearTimeout(watchdog);
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			await done;
		},
	};
}

async function runToCompletion(arm: string, mode: "seed" | "read", receipt: string): Promise<number> {
	const process = spawnWorker(arm, mode, receipt);
	try {
		const result = await process.done;
		if (result.code !== 0 || result.timedOut) {
			throw new Error(`${mode} child ${process.child.pid} did not complete: ${JSON.stringify(result)}`);
		}
		if (mode === "seed") {
			const seeded: { pid: number } = await Bun.file(receipt).json();
			expect(seeded.pid).toBe(process.child.pid);
		}
		return process.child.pid;
	} finally {
		await process.close();
	}
}

async function loadedCommands(arm: string, receiptName: string): Promise<string[]> {
	const receiptPath = path.join(arm, receiptName);
	const pid = await runToCompletion(arm, "read", receiptPath);
	const receipt: LoadReceipt = await Bun.file(receiptPath).json();
	expect(receipt.pid).toBe(pid);
	expect(receipt.errors).toEqual([]);
	const { plugins } = fixturePaths(arm);
	const commands: string[] = [];
	for (const extension of receipt.extensions) {
		for (const command of extension.commands) {
			if (command !== oldCommand && command !== newCommand && command !== controlCommand) continue;
			const name = command === controlCommand ? control : plugin;
			const linkEntry = path.join(plugins, "node_modules", name, "extension.ts");
			expect(await fs.realpath(extension.path)).toBe(await fs.realpath(linkEntry));
			commands.push(command);
		}
	}
	return commands.sort();
}

function isPublication(message: unknown): message is Publication {
	return (
		typeof message === "object" &&
		message !== null &&
		"pid" in message &&
		typeof message.pid === "number" &&
		"kind" in message &&
		(message.kind === "legacy" || message.kind === "generation") &&
		"phase" in message &&
		(message.phase === "before" || message.phase === "after") &&
		"from" in message &&
		typeof message.from === "string" &&
		"to" in message &&
		typeof message.to === "string"
	);
}

async function reinstall(arm: string, outcome: "kill-before" | "kill-after" | "complete") {
	await createFixture(arm);
	await runToCompletion(arm, "seed", path.join(arm, "seed.json"));
	expect(await loadedCommands(arm, "before.json")).toEqual([oldCommand, controlCommand].sort());
	const { plugins, catalog } = fixturePaths(arm);
	const registry = path.join(plugins, "installed_plugins.json");
	const before = await Bun.file(registry).text();
	const initial: { plugins: Record<string, { installPath: string }[]> } = JSON.parse(before);
	const installedPath = initial.plugins[`${plugin}@${marketplace}`]?.[0]?.installPath;
	if (!installedPath) throw new Error("The previous install was not registered");
	const link = path.join(plugins, "node_modules", plugin);
	const oldLink = await fs.readlink(link);
	await Bun.write(path.join(catalog, "plugins", plugin, "extension.ts"), extensionSource(newCommand));

	const phase = outcome === "kill-before" ? "before" : "after";
	const ready = Promise.withResolvers<unknown>();
	const writerReceipt = path.join(arm, "writer.json");
	const process = spawnWorker(arm, "replace", writerReceipt, { installedPath, phase, ipc: ready.resolve });
	let publication: Publication;
	try {
		const event = await Promise.race([
			ready.promise,
			process.done.then(result => {
				throw new Error(`Writer exited without a publication barrier: ${JSON.stringify(result)}`);
			}),
		]);
		if (!isPublication(event) || event.pid !== process.child.pid || event.phase !== phase) {
			throw new Error("Wrong writer or phase at publication barrier");
		}
		publication = event;
		const cache = path.join(plugins, "cache", "plugins");
		expect(path.dirname(event.from)).toBe(cache);
		expect(path.dirname(event.to)).toBe(cache);
		expect(process.child.exitCode).toBeNull();
		expect(process.child.signalCode).toBeNull();
		if (outcome === "complete") process.child.send("release-publication");
		else process.child.kill("SIGKILL");
		const result = await process.done;
		if (result.timedOut) throw new Error(`Publication child hit its watchdog: ${result.stderr}`);
		if (outcome !== "complete") {
			expect(process.child.signalCode).toBe("SIGKILL");
			expect(await Bun.file(registry).text()).toBe(before);
			expect(await fs.readlink(link)).toBe(oldLink);
		} else if (result.code !== 0) {
			throw new Error(`Released publication child failed: ${JSON.stringify(result)}`);
		}
	} finally {
		await process.close();
	}
	const commands = await loadedCommands(arm, "fresh-after.json");
	const registered: typeof initial = await Bun.file(registry).json();
	const registeredPath = registered.plugins[`${plugin}@${marketplace}`]?.[0]?.installPath;
	if (!registeredPath) throw new Error("The reinstall lost the registry entry");
	let registryCopy: string | null = null;
	try {
		const source = await Bun.file(path.join(registeredPath, "extension.ts")).text();
		registryCopy = [oldCommand, newCommand].find(command => extensionSource(command) === source) ?? source;
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	const observations: WriteReceipt | undefined =
		outcome === "complete" ? await Bun.file(writerReceipt).json() : undefined;
	if (observations && observations.pid !== publication.pid) throw new Error("Wrong writer observation receipt");
	return { commands, registryCopy, observations, publication };
}

// This contract observes the POSIX signal used to end the exact writer and a real runtime symlink.
it.skipIf(process.platform === "win32")(
	"keeps the installed marketplace extension loadable when same-version cache publication is killed",
	async () => {
		const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "omp-cache-publication-"));
		try {
			const root = await fs.realpath(scratch);
			await fs.mkdir(path.join(root, "bun-transpiler"));
			const beforePublish = await reinstall(path.join(root, "before-publish"), "kill-before");
			const interrupted = await reinstall(path.join(root, "interrupted"), "kill-after");
			const complete = await reinstall(path.join(root, "complete"), "complete");
			expect({
				beforePublishDiscovery: beforePublish.commands,
				beforePublishRegistryCopy: beforePublish.registryCopy,
				interruptedDiscovery: interrupted.commands,
				interruptedRegistryCopy: interrupted.registryCopy,
				completedDiscovery: complete.commands,
				completedRegistryCopy: complete.registryCopy,
				referencedCacheRemovals: complete.observations?.referencedCacheRemovals,
				runtimeLinkGaps: complete.observations?.runtimeLinkGaps,
				runtimeLinkReplacements: complete.observations?.runtimeLinkReplacements,
			}).toEqual({
				beforePublishDiscovery: [oldCommand, controlCommand].sort(),
				beforePublishRegistryCopy: oldCommand,
				interruptedDiscovery: [oldCommand, controlCommand].sort(),
				interruptedRegistryCopy: oldCommand,
				completedDiscovery: [newCommand, controlCommand].sort(),
				completedRegistryCopy: newCommand,
				referencedCacheRemovals: [],
				runtimeLinkGaps: [],
				runtimeLinkReplacements: [complete.publication.to],
			});
		} finally {
			await fs.rm(scratch, { recursive: true, force: true });
		}
	},
	180_000,
);
