import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import {
	hasResolvableTranscript,
	resetRegisteredArtifactDirsForTests,
} from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { InternalUrlFilesystem } from "@oh-my-pi/pi-coding-agent/internal-urls/url-filesystem";
import { AgentRegistry, type AgentRegistryApi, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { ensurePersistedRoster } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import { ShellFsOp } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { resourceText } from "../helpers/resource-text";
import { readText, sessionJsonl, userMessage } from "../helpers/ucodingagen8";

/** Directory a roster scan reads for a root (`<sessionFile>` minus `.jsonl`). */
function scanDir(sessionFile: string): string {
	return sessionFile.slice(0, -".jsonl".length);
}

function countReaddirs(readdirs: string[], dir: string): number {
	return readdirs.filter(target => target === dir).length;
}

/** Record listings without changing what the caller requested from readdir. */
function spyOnReaddirs() {
	const spy = spyOn(fs.promises, "readdir");
	return () => spy.mock.calls.map(([target]) => String(target));
}

function makeSession(cwd: string, sessionFile: string | null = null): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => sessionFile,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "grep.contextBefore": 0, "grep.contextAfter": 0 }),
	};
}

async function setupRoot(dir: string, label: string) {
	const root = path.join(dir, label.toLowerCase(), "main.jsonl");
	const child = path.join(scanDir(root), "Worker.jsonl");
	const artifact = path.join(scanDir(root), "Worker.md");
	await Bun.write(root, sessionJsonl(label));
	await Bun.write(
		child,
		sessionJsonl("worker", [
			{ type: "session_init", id: "init", systemPrompt: "review", task: `task-${label}`, tools: ["read"] },
			{ type: "message", id: "m", message: userMessage(`secret-${label}-line`) },
		]),
	);
	await Bun.write(artifact, `${label} OUTPUT`);
	return { root, child, artifact };
}

/** Install the A/B trap: B's roster scan ran first AND the global Main ref is B. */
async function installGlobalMainB(registry: AgentRegistryApi, rootB: string): Promise<void> {
	await ensurePersistedRoster(registry, rootB);
	registry.register({
		id: MAIN_AGENT_ID,
		displayName: MAIN_AGENT_ID,
		kind: "main",
		session: null,
		sessionFile: rootB,
		status: "running",
	});
}

describe("internal URL tools resolve against the caller root (A/B same ids)", () => {
	let tmp: TempDir;
	let dir: string;
	let readdirs: () => string[];
	let rootA: string;
	let rootB: string;
	let childA: string;
	let childB: string;
	let artifactA: string;
	let artifactB: string;

	function reset() {
		AgentRegistry.resetGlobalForTests();
		InternalUrlRouter.resetForTests();
		resetRegisteredArtifactDirsForTests();
	}

	beforeEach(async () => {
		reset();
		tmp = TempDir.createSync("caller-root-ab-");
		dir = tmp.path();
		({ root: rootA, child: childA, artifact: artifactA } = await setupRoot(dir, "A"));
		({ root: rootB, child: childB, artifact: artifactB } = await setupRoot(dir, "B"));
		readdirs = spyOnReaddirs();
		await installGlobalMainB(AgentRegistry.global(), rootB);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		reset();
		await tmp.remove();
	});

	async function grep(root: string, label: "A" | "B", scheme: "history" | "agent") {
		const pattern = (rootLabel: string) =>
			scheme === "history" ? `secret-${rootLabel}-line` : `${rootLabel} OUTPUT`;
		const result = await new GrepTool(makeSession(dir, root)).execute("grep-worker", {
			pattern: pattern(label),
			path: `${scheme}://Worker`,
		});
		const text = readText(result);
		expect(text).toContain(pattern(label));
		expect(text).not.toContain(pattern(label === "A" ? "B" : "A"));
	}

	it("greps the caller's history and output and reuses its settled roster", async () => {
		expect(AgentRegistry.global().get("Worker")?.sessionFile).toBe(childB);
		await grep(rootA, "A", "agent");
		await grep(rootA, "A", "history");
		await grep(rootA, "A", "history");
		expect(AgentRegistry.global().get("Worker")?.sessionFile).toBe(childA);
		expect(countReaddirs(readdirs(), scanDir(rootA))).toBe(1);
		expect(countReaddirs(readdirs(), scanDir(rootB))).toBe(1);
	});

	it("bash opens the caller root's agent:// output when the global Main is the other root", async () => {
		const open = { read: true, write: false, append: false, truncate: false, create: false, createNew: false };
		const openWorker = (context: { cwd: string; sessionFile?: string }) =>
			new InternalUrlFilesystem({ context, tier: "exec" }).handle({
				op: ShellFsOp.Open,
				path: "agent://Worker",
				open,
			});

		expect((await openWorker({ cwd: dir, sessionFile: rootA })).local).toBe(artifactA);

		// No caller session file: keep the pre-existing global behavior (B's
		// Main-owned dir wins) instead of guessing a caller root.
		expect((await openWorker({ cwd: dir })).local).toBe(artifactB);
	});

	it("switching the caller root switches which root's history and agent output win", async () => {
		for (const [root, label] of [
			[rootA, "A"],
			[rootB, "B"],
		] as const) {
			await grep(root, label, "history");
			await grep(root, label, "agent");
		}
		expect(AgentRegistry.global().get("Worker")?.sessionFile).toBe(childB);

		expect(countReaddirs(readdirs(), scanDir(rootA))).toBe(1);
		expect(countReaddirs(readdirs(), scanDir(rootB))).toBe(2);
	});

	it("a caller root with no artifacts falls back gracefully to the global registry", async () => {
		const rootC = path.join(dir, "c", "main.jsonl");
		await grep(rootC, "B", "history");
		await grep(rootC, "B", "agent");
	});

	it("resolves and locates the caller's registered nested output before a foreign parent directory", async () => {
		const registry = AgentRegistry.global();
		const id = "Parent.Child";
		const nested = [];
		for (const [root, label] of [
			[rootA, "caller"],
			[rootB, "foreign"],
		] as const) {
			const parent = path.join(scanDir(root), "Parent");
			const transcript = path.join(parent, `${id}.jsonl`);
			const output = path.join(parent, `${id}.md`);
			for (const [file, name] of [
				[`${parent}.jsonl`, "parent"],
				[transcript, "child"],
			] as const) {
				await Bun.write(
					file,
					sessionJsonl(`${label}-${name}`, [
						{ type: "session_init", id: "init", systemPrompt: "review", task: name, tools: ["read"] },
					]),
				);
			}
			await Bun.write(output, `${label} nested output`);
			nested.push({ parent, transcript, output });
		}
		const [caller, foreign] = nested;
		registry.register({
			id: "Parent",
			displayName: "Parent",
			kind: "sub",
			status: "parked",
			session: null,
			sessionFile: `${foreign!.parent}.jsonl`,
		});
		registry.register({
			id,
			displayName: id,
			kind: "sub",
			status: "parked",
			session: null,
			sessionFile: caller!.transcript,
		});

		const router = InternalUrlRouter.instance();
		const context = { sessionFile: rootA };
		const url = `agent://${id}`;
		const located = await router.locate(url, context);
		const resource = await router.resolve(url, context);
		expect([located, resourceText(resource)]).toEqual([caller!.output, "caller nested output"]);
	});

	it.each(["OnlyForeign", "onlyforeign"])("reads a listed foreign parked transcript as %s", async requested => {
		const id = "OnlyForeign";
		const transcript = path.join(scanDir(rootB), `${id}.jsonl`);
		const text = "older parked turn from the previous root";
		await Bun.write(transcript, sessionJsonl(id, [{ type: "message", id: "m", message: userMessage(text) }]));
		const registry = AgentRegistry.global();
		registry.register({
			id: MAIN_AGENT_ID,
			displayName: MAIN_AGENT_ID,
			kind: "main",
			session: null,
			sessionFile: rootA,
			status: "running",
		});
		registry.register({
			id,
			displayName: id,
			kind: "sub",
			status: "parked",
			session: null,
			sessionFile: transcript,
		});

		const router = InternalUrlRouter.instance();
		const context = { sessionFile: rootA };
		expect(resourceText(await router.resolve("history://", context))).toContain("| OnlyForeign | parked |");
		expect(await hasResolvableTranscript(requested, context)).toBe(true);
		const url = `history://${requested}`;
		expect(await router.locate(url, context)).toBe(transcript);
		expect(resourceText(await router.resolve(url, context))).toContain(text);
	});

	it.each(["agent", "history"] as const)(
		"reads a known %s URL without a listing, and still discovers an unregistered parked agent",
		async scheme => {
			const registry = AgentRegistry.global();
			registry.register({
				id: "Worker",
				displayName: "Worker",
				kind: "sub",
				status: "parked",
				session: null,
				sessionFile: childA,
			});
			await Bun.write(
				path.join(scanDir(rootA), "Unregistered.jsonl"),
				sessionJsonl("unregistered", [
					{ type: "session_init", id: "init", systemPrompt: "review", task: "cold task", tools: ["read"] },
					{ type: "message", id: "m", message: userMessage("unregistered transcript") },
				]),
			);
			const router = InternalUrlRouter.instance();
			const context = { sessionFile: rootA };
			const start = readdirs().length;
			const known = await router.resolve(`${scheme}://Worker`, context);
			expect(resourceText(known)).toContain(scheme === "agent" ? "A OUTPUT" : "secret-A-line");
			const knownListings = readdirs().slice(start);

			expect(registry.get("Unregistered")).toBeUndefined();
			await router.resolve(`${scheme}://Unregistered`, context);
			expect(registry.get("Unregistered")?.status).toBe("parked");
			expect(readdirs().slice(start + knownListings.length)).toContain(scanDir(rootA));
			expect(knownListings).toEqual([]);
		},
	);

	it("agent://Worker/<field> pairs the sidecar with the SAME root as the matched Worker.md", async () => {
		// Root A has no sidecar; root B has one with a different payload. A's
		// caller must never answer with B's sidecar.
		await Bun.write(artifactA, JSON.stringify({ count: 1 }));
		await Bun.write(artifactB, JSON.stringify({ count: 2 }));
		await Bun.write(path.join(dir, "b", "main", "Worker.json"), JSON.stringify({ count: 2 }));

		const router = InternalUrlRouter.instance();
		const resource = await router.resolve("agent://Worker/count", { sessionFile: rootA });
		expect(JSON.parse(resourceText(resource))).toBe(1);
		expect(resource.sourcePath?.endsWith(path.join("a", "main", "Worker.md"))).toBe(true);
	});
});
