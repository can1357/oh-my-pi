/**
 * agent:// and history:// reads in a large session tree.
 *
 * Each filesystem call such a read awaits waits for a turn of the event loop.
 * In a busy process with 2,341 subagent transcripts in 360 directories one
 * turn took about 0.35 s, and a read that walked the tree waited 15 minutes to
 * 2 hours: the roster refresh after any one agent ended probed every
 * transcript again, and the agent:// lookup listed the directory of every
 * registered agent one at a time.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { AgentProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/agent-protocol";
import { resetRegisteredArtifactDirsForTests } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { ensurePersistedRoster } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { TempDir } from "@oh-my-pi/pi-utils";

function transcript(id: string): string {
	return `${[
		JSON.stringify({
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id,
			timestamp: "2026-12-17T00:00:00.000Z",
			cwd: "/tmp",
		}),
		JSON.stringify({
			type: "session_init",
			id: `si-${id}`,
			parentId: null,
			timestamp: "2026-12-17T00:00:01.000Z",
			systemPrompt: "review",
			task: `task of ${id}`,
			tools: ["read"],
		}),
	].join("\n")}\n`;
}

let tempDir: TempDir;

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	InternalUrlRouter.resetForTests();
	resetRegisteredArtifactDirsForTests();
	tempDir = TempDir.createSync("@omp-stale-roster-reads-");
});

afterEach(() => {
	vi.restoreAllMocks();
	AgentRegistry.resetGlobalForTests();
	InternalUrlRouter.resetForTests();
	resetRegisteredArtifactDirsForTests();
	tempDir.removeSync();
});

/** Root transcript with Worker (output published), Lead with Lead.Helper (output published), and Other with Other.Child. */
function writeTree(root: string): { rootFile: string; rootDir: string } {
	const rootFile = path.join(root, "main.jsonl");
	const rootDir = rootFile.slice(0, -".jsonl".length);
	const leadDir = path.join(rootDir, "Lead");
	const otherDir = path.join(rootDir, "Other");
	fs.mkdirSync(leadDir, { recursive: true });
	fs.mkdirSync(otherDir, { recursive: true });
	fs.writeFileSync(
		rootFile,
		`${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: "main", timestamp: "2026-12-17T00:00:00.000Z", cwd: "/tmp" })}\n`,
	);
	fs.writeFileSync(path.join(rootDir, "Worker.jsonl"), transcript("worker"));
	fs.writeFileSync(path.join(rootDir, "Worker.md"), "worker output\n");
	fs.writeFileSync(path.join(rootDir, "Lead.jsonl"), transcript("lead"));
	fs.writeFileSync(path.join(leadDir, "Lead.Helper.jsonl"), transcript("helper"));
	fs.writeFileSync(path.join(leadDir, "Lead.Helper.md"), "helper output\n");
	fs.writeFileSync(path.join(rootDir, "Other.jsonl"), transcript("other"));
	fs.writeFileSync(path.join(otherDir, "Other.Child.jsonl"), transcript("other-child"));
	return { rootFile, rootDir };
}

it("agent:// and history:// reads after an agent ends probe no unchanged transcript", async () => {
	const root = tempDir.path();
	const { rootFile } = writeTree(root);
	const registry = AgentRegistry.global();
	await ensurePersistedRoster(registry, rootFile);
	expect(registry.get("Other.Child")?.status).toBe("parked");

	// Worker ends: the registry drops its ref, which makes the roster stale.
	expect(registry.unregister("Worker")).toBe(true);
	// Each awaited probe waits for a turn of the event loop. The rescan awaits
	// a tombstone probe only for a transcript it registers again.
	const probed: string[] = [];
	const realAccess = fsp.access;
	const record = ((target: fs.PathLike, mode?: number) => {
		probed.push(String(target));
		return realAccess(target, mode);
	}) as typeof fsp.access;
	vi.spyOn(fs.promises, "access").mockImplementation(record);
	vi.spyOn(fsp, "access").mockImplementation(record);
	const router = InternalUrlRouter.instance();
	const context = { cwd: root, sessionFile: rootFile };

	const output = await router.resolve("agent://Lead.Helper", context);
	expect(output.content).toBe("helper output\n");
	const history = await router.resolve("history://Lead.Helper", context);
	expect(history.content).toContain("Lead.Helper (parked)");

	expect(registry.get("Worker")?.status).toBe("parked");
	expect(probed.filter(target => target.endsWith(".tombstone"))).toEqual([
		path.join(root, "main", "Worker.jsonl.tombstone"),
	]);
});

it("agent:// completion lists the agents' output directories without holding the event loop", async () => {
	const root = tempDir.path();
	const { rootFile } = writeTree(root);
	const registry = AgentRegistry.global();
	await ensurePersistedRoster(registry, rootFile);
	// No Main ref here names the root's own directory, so Worker.md beside it is not offered.
	expect((await new AgentProtocolHandler().complete()).map(completion => completion.value)).toEqual(["Lead.Helper"]);

	// A registered agent for each of 60 directories, standing in for the thousands of a large session tree.
	for (let index = 0; index < 60; index++) {
		const dir = path.join(root, "many", `Agent${index}`);
		fs.mkdirSync(dir, { recursive: true });
		registry.register({
			id: `Agent${index}`,
			displayName: `Agent${index}`,
			kind: "sub",
			parentId: "Main",
			session: null,
			sessionFile: `${dir}.jsonl`,
			status: "parked",
		});
	}
	// Each listing takes 1 ms here, as on a slow disk: 60 ms in all, several frames.
	let listed = 0;
	const realReaddir = fsp.readdir;
	const countAsync = ((target: fs.PathLike, options?: unknown) => {
		listed++;
		return realReaddir(target, options as never);
	}) as unknown as typeof fsp.readdir;
	vi.spyOn(fs.promises, "readdir").mockImplementation(countAsync);
	vi.spyOn(fsp, "readdir").mockImplementation(countAsync);
	const realReaddirSync = fs.readdirSync;
	vi.spyOn(fs, "readdirSync").mockImplementation(((target: fs.PathLike, options?: unknown) => {
		listed++;
		const end = performance.now() + 1;
		while (performance.now() < end) {}
		return realReaddirSync(target, options as never);
	}) as unknown as typeof fs.readdirSync);
	// Completion runs as a reference is typed. Listing every agent's directory
	// in one go holds input and timers for the whole enumeration; a timer set
	// before it must run while it lists.
	let listedWhenTimerRan: number | undefined;
	setTimeout(() => {
		listedWhenTimerRan = listed;
	}, 0);
	await new AgentProtocolHandler().complete();
	expect(listed).toBeGreaterThan(60);
	expect(listedWhenTimerRan).toBeDefined();
	expect(listedWhenTimerRan!).toBeLessThan(listed);
}, 30_000);
