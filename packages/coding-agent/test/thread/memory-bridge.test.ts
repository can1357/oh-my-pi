import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { HindsightApi } from "../../src/hindsight/client";
import { loadHindsightConfig } from "../../src/hindsight/config";
import { HindsightSessionState } from "../../src/hindsight/state";
import type { MnemopiBackendConfig } from "../../src/mnemopi/config";
import { loadMnemopi, loadMnemopiCore } from "../../src/mnemopi/module";
import { MnemopiSessionState } from "../../src/mnemopi/state";
import { AgentSession } from "../../src/session/agent-session";
import { SessionManager } from "../../src/session/session-manager";
import { memoryThreadService } from "../../src/thread/services/memory";
import type { MemoryProbe } from "../fixtures/memory-bridge-worker";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { type ServiceWorker, startServiceWorker } from "../helpers/service-worker";

function mnemopiConfig(dbPath: string): MnemopiBackendConfig {
	return {
		dbPath,
		bank: "bridge-bank",
		autoRecall: false,
		autoRetain: false,
		polyphonicRecall: false,
		enhancedRecall: false,
		proactiveLinking: false,
		retainEveryNTurns: 3,
		recallLimit: 10,
		recallContextTurns: 1,
		recallMaxQueryChars: 800,
		injectionTokenLimit: 1024,
		debug: false,
		providerOptions: { noEmbeddings: true, llm: false },
		llmMode: "none",
	};
}

describe("memory thread service", () => {
	let tempDir = "";
	let parentSession: AgentSession;
	let fixture: ServiceWorker<MemoryProbe>;
	let probe: MemoryProbe;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-memory-thread-"));
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("bundled anthropic/claude-sonnet-4-5 missing");
		parentSession = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Parent"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({}),
			modelRegistry: new ModelRegistry(createInMemoryAuthStorage()),
		});

		fixture = await startServiceWorker<MemoryProbe>(new URL("../fixtures/memory-bridge-worker.ts", import.meta.url), [
			memoryThreadService,
		]);
		probe = fixture.probe;
	}, 30_000);

	afterEach(async () => {
		await fixture.stop();
		vi.restoreAllMocks();
		await parentSession.dispose();
		await fs.rm(tempDir, { recursive: true, force: true });
	});

	it("routes a worker Hindsight alias's retains, bank confirmation, and recalls through main's client and bank set", async () => {
		const client = new HindsightApi({ baseUrl: "http://hindsight.invalid" });
		const createBank = vi.spyOn(client, "createBank").mockResolvedValue({});
		const retainBatch = vi.spyOn(client, "retainBatch").mockResolvedValue({});
		const recall = vi
			.spyOn(client, "recall")
			.mockResolvedValue({ results: [{ id: "m1", text: "the deploy host is alpha-7" }] });
		const banksSet = new Set<string>();
		const parent = new HindsightSessionState({
			sessionId: "parent-session",
			client,
			bankId: "main-bank",
			retainTags: ["project:alpha"],
			recallTags: ["project:alpha"],
			recallTagsMatch: "any",
			config: loadHindsightConfig(Settings.isolated({ "hindsight.apiUrl": "http://hindsight.invalid" })),
			session: parentSession,
			banksSet,
		});
		parent.lastRecallSnippet = "<memories>parent recall</memories>";

		const report = await probe.hindsightChild(parent, "worker fact", "deploy host");

		expect(report).toMatchObject({
			aliasesRemoteParent: true,
			remoteClient: true,
			remoteBankSet: true,
			bankId: "main-bank",
		});
		// The bank was confirmed once, in main's set, through main's client.
		expect(createBank).toHaveBeenCalledTimes(1);
		expect(createBank.mock.calls[0]?.[0]).toBe("main-bank");
		expect([...banksSet]).toEqual(["main-bank"]);
		// The alias's queued retain landed on main's client, tagged and attributed like an in-process alias.
		expect(retainBatch).toHaveBeenCalledTimes(1);
		const [bankId, items, options] = retainBatch.mock.calls[0] ?? [];
		expect(bankId).toBe("main-bank");
		expect(options).toEqual({ async: true });
		expect(items).toHaveLength(1);
		expect(items?.[0]).toMatchObject({
			content: "worker fact",
			context: "from worker",
			tags: ["project:alpha"],
			metadata: { session_id: report.childSessionId },
		});
		expect(items?.[0]?.timestamp).toBeInstanceOf(Date);
		// Recall ran on main's client with the parent's tag filter.
		expect(recall).toHaveBeenCalledTimes(1);
		expect(recall.mock.calls[0]?.[0]).toBe("main-bank");
		expect(recall.mock.calls[0]?.[1]).toBe("deploy host");
		expect(recall.mock.calls[0]?.[2]).toMatchObject({ tags: ["project:alpha"], tagsMatch: "any" });
		expect(report.recalled).toContain("the deploy host is alpha-7");
		// The child's prompt reads the parent's live recall snippet.
		expect(report.instructions).toContain("<memories>parent recall</memories>");
		// Aliases never auto-recall or auto-retain on the parent's behalf.
		expect(parent.lastRetainedTurn).toBe(0);
		parent.dispose();
	});

	it("aborts main's mental model search request when the worker alias's caller aborts", async () => {
		const client = new HindsightApi({ baseUrl: "http://hindsight.invalid" });
		const started = Promise.withResolvers<AbortSignal>();
		const mainAborted = Promise.withResolvers<void>();
		vi.spyOn(client, "searchMentalModels").mockImplementation((_bankId, _query, options) => {
			const hang = Promise.withResolvers<never>();
			const signal = options?.signal;
			if (!signal) throw new Error("main received no abort signal");
			signal.addEventListener("abort", () => {
				mainAborted.resolve();
				hang.reject(new Error("main search aborted"));
			});
			started.resolve(signal);
			return hang.promise;
		});
		const parent = new HindsightSessionState({
			sessionId: "parent-session",
			client,
			bankId: "main-bank",
			recallTags: ["project:alpha"],
			recallTagsMatch: "any",
			config: loadHindsightConfig(Settings.isolated({ "hindsight.apiUrl": "http://hindsight.invalid" })),
			session: parentSession,
			banksSet: new Set(),
		});
		const controller = new AbortController();
		const outcome = probe.searchMentalModels(parent, "deploy", controller.signal);
		const seen = await started.promise;
		expect(seen.aborted).toBe(false);
		controller.abort();
		await mainAborted.promise;
		expect(seen.aborted).toBe(true);
		expect(await outcome).toEqual(expect.any(String));
		parent.dispose();
	});

	it("lands a worker Mnemopi alias's writes in main's live banks and reads them back", async () => {
		await Promise.all([loadMnemopi(), loadMnemopiCore()]);
		const parent = new MnemopiSessionState({
			sessionId: "parent-session",
			config: mnemopiConfig(path.join(tempDir, "mnemopi.db")),
			session: parentSession,
		});
		try {
			const report = await probe.mnemopiChild(parent, "the staging database lives on beta-9");

			expect(report.aliasesRemoteParent).toBe(true);
			// The write is in main's store, visible to main without any sync step.
			expect((await parent.getScopedMemory(report.storedId))?.row.content).toBe(
				"the staging database lives on beta-9",
			);
			expect(report.readBack).toBe("the staging database lives on beta-9");
			expect(report.recalledIds).toContain(report.storedId);
			expect(report.workingCount).toBe(1);

			// An edit from the worker mutates main's row.
			expect(await probe.mnemopiForget(report.storedId)).toBe("deleted");
			expect(await parent.getScopedMemory(report.storedId)).toBeNull();
		} finally {
			await parent.dispose({ consolidate: false });
		}
	});
});
