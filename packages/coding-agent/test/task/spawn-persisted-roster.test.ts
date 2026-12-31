import { expect, it, vi } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { ensurePersistedRoster } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

async function transcript(
	cwd: string,
	dir: string,
	storage: FileSessionStorage,
): Promise<{ file: string; artifactsDir: string; id: string }> {
	const manager = SessionManager.create(cwd, dir, storage);
	try {
		await manager.ensureOnDisk();
		manager.appendSessionInit({ systemPrompt: ["test prompt"], task: "earlier task", tools: ["read"] });
		manager.appendMessage({ role: "user", content: "earlier work", timestamp: Date.now() });
		const file = manager.getSessionFile();
		const artifactsDir = manager.getArtifactsDir();
		if (!file || !artifactsDir) throw new Error("Expected a persisted transcript and its artifacts directory");
		return { file, artifactsDir, id: manager.getSessionId() };
	} finally {
		await manager.close();
	}
}

it("starts an IRC-enabled subagent without listing older transcripts, which are still discoverable on demand", async () => {
	using temp = TempDir.createSync("omp-cold-spawn-");
	const cwd = temp.path();
	const storage = new FileSessionStorage();
	const root = await transcript(cwd, temp.join("sessions"), storage);
	const template = await transcript(cwd, temp.join("template"), storage);
	const contents = await Bun.file(template.file).text();
	const { artifactsDir } = root;
	const transcriptCount = 32;
	for (let i = 0; i < transcriptCount; i++) {
		await Bun.write(path.join(artifactsDir, `Older${i}.jsonl`), contents.replaceAll(template.id, randomUUID()));
	}
	const foreign = path.join(template.artifactsDir, "Foreign.jsonl");
	await Bun.write(foreign, contents.replaceAll(template.id, randomUUID()));

	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	const registry = AgentRegistry.global();
	for (const [id, sessionFile] of [
		["Older0", path.join(artifactsDir, "Older0.jsonl")],
		["Foreign", foreign],
	] as const) {
		registry.register({ id, displayName: id, kind: "sub", session: null, sessionFile, status: "parked" });
	}
	const authStorage = createInMemoryAuthStorage();
	const source = "test/spawn-persisted-roster";
	registerMockApi(source);
	try {
		authStorage.keys.setRuntime("mock", "test-key");
		let listingsAtFirstModelCall: number | undefined;
		// A scan would also add the previously unknown parked peers to the registry.
		let parkedAtFirstModelCall: number | undefined;
		let firstSystemPrompt: readonly string[] | undefined;
		// Plain FileSessionStorage uses the scanner's filesystem fallback, not listFilesSync.
		const readdir = vi.spyOn(fs.promises, "readdir");
		const listings = () => readdir.mock.calls.filter(([dir]) => dir === artifactsDir).length;
		const model = createMockModel({
			handler: context => {
				listingsAtFirstModelCall ??= listings();
				parkedAtFirstModelCall ??= registry.list().filter(ref => ref.status === "parked").length;
				firstSystemPrompt ??= context.systemPrompt;
				return { content: ["done"] };
			},
		});
		const modelRegistry = new ModelRegistry(authStorage, temp.join("models.yml"));
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([model]);
		const result = await runSubprocess({
			cwd,
			artifactsDir,
			agent: {
				name: "task",
				description: "test",
				systemPrompt: "test",
				source: "bundled",
				tools: ["read", "write"],
			},
			task: "say done",
			index: 0,
			id: "Fresh",
			modelOverride: `${model.provider}/${model.id}`,
			authStorage,
			modelRegistry,
			settings: Settings.isolated({ "advisor.enabled": false }),
			sessionStorage: storage,
			enableIrc: true,
			enableLsp: false,
			enableMCP: false,
			preloadedExtensionPaths: [],
			preloadedPreparedExtensions: [],
			preloadedCustomToolPaths: [],
		});
		expect(result.exitCode).toBe(0);

		// Positive control: both probes see the real scan when a lookup runs it, here in a registry of its own,
		// which no scan at spawn can have settled already.
		const listingsBeforeDiscovery = listings();
		const lookupRegistry = new AgentRegistry();
		await ensurePersistedRoster(lookupRegistry, root.file, storage);
		expect(listings()).toBeGreaterThan(listingsBeforeDiscovery);
		expect(lookupRegistry.get("Older31")).toMatchObject({
			status: "parked",
			sessionFile: path.join(artifactsDir, "Older31.jsonl"),
		});
		expect(lookupRegistry.list().filter(ref => ref.status === "parked" && /^Older\d+$/.test(ref.id))).toHaveLength(
			transcriptCount,
		);
		expect(listingsAtFirstModelCall).toBe(0);
		expect(parkedAtFirstModelCall).toBe(2);
		// The provider sees the number of parked peers in this tree, but not their identities.
		const roster = firstSystemPrompt?.join("\n");
		expect(roster).toMatch(/\b1 parked peer/);
		expect(roster).not.toContain("Older0");
		expect(roster).not.toContain("Foreign");
	} finally {
		vi.restoreAllMocks();
		await AgentLifecycleManager.global().dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		unregisterCustomApis(source);
		await authStorage.close();
	}
}, 60_000);
