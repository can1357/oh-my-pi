/**
 * `/tan` inherits the parent's conversation for context, not as new memory.
 * The clone sends the parent's recalled prompt unchanged and retains only
 * the work added to its own transcript.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { hindsightBackend } from "@oh-my-pi/pi-coding-agent/hindsight/backend";
import { mnemopiBackend } from "@oh-my-pi/pi-coding-agent/mnemopi/backend";
import { getMnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { supermemoryBackend } from "@oh-my-pi/pi-coding-agent/supermemory/backend";
import { TempDir } from "@oh-my-pi/pi-utils";
import { asGlobalFetch } from "../helpers/fetch-mock";
import { mockSessionStream, openMockSession, runTanJob } from "../helpers/Ucodingagen10";

const MEMORY = "The deploy host is alpha-7.";

afterEach(() => {
	vi.restoreAllMocks();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

function createParent(dir: TempDir, auth: AuthStorage, settings: Settings) {
	return openMockSession(dir, auth, {
		settings,
		sessionManager: SessionManager.create(dir.path(), dir.join("parent")),
	});
}

async function runTan(parent: AgentSession, work: string, onClone: () => Promise<void>, beforeClone?: () => void) {
	const realCreate = sdk.createAgentSession;
	vi.spyOn(sdk, "createAgentSession").mockImplementation(async options => {
		beforeClone?.();
		const created = await realCreate(options);
		await onClone();
		return created;
	});
	await runTanJob(parent, work);
}

it("sends the parent's recalled system prompt unchanged from a /tan clone", async () => {
	using dir = TempDir.createSync("omp-tan-memory-recall-");
	const auth = await AuthStorage.create(dir.join("auth.db"));
	auth.keys.setRuntime("muse-code", "test-key");
	const systemPrompts: string[][] = [];
	vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network is disabled in this test"));
	mockSessionStream("alpha-7", (_model, context) => {
		systemPrompts.push([...(context.systemPrompt ?? [])]);
	});
	// Sessions start Mnemopi in the background: [parent, clone] settle as each start finishes.
	const mnemopiStarts = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	const realStart = mnemopiBackend.start;
	const pendingStarts = [...mnemopiStarts];
	vi.spyOn(mnemopiBackend, "start").mockImplementation(async options => {
		await realStart.call(mnemopiBackend, options);
		pendingStarts.shift()?.resolve();
	});
	const settings = Settings.isolated({
		"marketplace.autoUpdate": "off",
		"compaction.enabled": false,
		"task.enableLsp": false,
		"memory.backend": "mnemopi",
		"mnemopi.scoping": "global",
		"mnemopi.dbPath": dir.join("mnemopi.db"),
		"mnemopi.noEmbeddings": true,
		"mnemopi.llmMode": "none",
		"mnemopi.autoRetain": false,
		"mnemopi.recallRelevance": "off",
	});
	try {
		const parent = await createParent(dir, auth, settings);
		try {
			await mnemopiStarts[0]!.promise;
			await getMnemopiSessionState(parent)!.rememberScoped(MEMORY);
			await parent.prompt("Where is the deploy host?");
			await parent.prompt("And which host serves staging?");
			const parentPrompt = systemPrompts.at(-1)!;
			expect(parentPrompt.join("\n").split(MEMORY)).toHaveLength(2);

			const requestsBeforeClone = systemPrompts.length;
			await runTan(parent, "Check the deploy host", () => mnemopiStarts[1]!.promise);
			const clonePrompt = systemPrompts[requestsBeforeClone];
			expect(clonePrompt).toEqual(parentPrompt);
		} finally {
			await parent.dispose();
		}
	} finally {
		auth.close();
	}
});

it("retains only new /tan turns in a separate Hindsight document", async () => {
	using dir = TempDir.createSync("omp-tan-hindsight-retain-");
	const auth = await AuthStorage.create(dir.join("auth.db"));
	auth.keys.setRuntime("muse-code", "test-key");
	const apiUrl = "http://hindsight.test";
	const documents = new Map<string, string>();
	const parentRetained = Promise.withResolvers<void>();
	const forkRetained = Promise.withResolvers<void>();
	const captureRetain = (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		if (!url.startsWith(`${apiUrl}/`)) throw new Error(`Unexpected request: ${url}`);
		if (url.endsWith("/memories") && init?.method === "POST") {
			const { items }: { items: { document_id: string; content: string }[] } = JSON.parse(String(init.body));
			for (const item of items) {
				documents.set(item.document_id, item.content);
				(item.document_id.includes(":tan:") ? forkRetained : parentRetained).resolve();
			}
		}
		return Response.json({});
	};
	vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(captureRetain));
	let reply = "The parent deploy host is alpha-7.";
	mockSessionStream(() => reply);
	const parentStarted = Promise.withResolvers<void>();
	const cloneStarted = Promise.withResolvers<void>();
	const realStart = hindsightBackend.start;
	vi.spyOn(hindsightBackend, "start").mockImplementation(async options => {
		await realStart.call(hindsightBackend, options);
		(options.session.sessionId.includes(":tan:") ? cloneStarted : parentStarted).resolve();
	});
	const settings = Settings.isolated({
		"marketplace.autoUpdate": "off",
		"compaction.enabled": false,
		"task.enableLsp": false,
		"memory.backend": "hindsight",
		"hindsight.apiUrl": apiUrl,
		"hindsight.autoRecall": false,
		"hindsight.mentalModelsEnabled": false,
		"hindsight.retainEveryNTurns": 1,
	});
	try {
		const parent = await createParent(dir, auth, settings);
		try {
			await parentStarted.promise;
			await parent.prompt("Parent transcript: the deploy host is alpha-7.");
			await parentRetained.promise;
			const parentDocument = documents.get(parent.sessionId);
			expect(parentDocument).toContain("the deploy host is alpha-7");
			expect(parentDocument).toContain("The parent deploy host is alpha-7.");
			reply = "Staging deploys from beta-2.";

			await runTan(parent, "Tan transcript: inspect staging.", () => cloneStarted.promise);
			await forkRetained.promise;
			const forkDocument = [...documents].find(([id]) => id.startsWith(`${parent.sessionId}:tan:`))?.[1];
			expect(forkDocument).toContain("inspect staging");
			expect(forkDocument).toContain("Staging deploys from beta-2.");
			expect(forkDocument).not.toContain("the deploy host is alpha-7");
			expect(forkDocument).not.toContain("The parent deploy host is alpha-7.");
			expect(documents.get(parent.sessionId)).toBe(parentDocument);
		} finally {
			await parent.dispose();
		}
	} finally {
		auth.close();
	}
});

/**
 * Runs a Supermemory parent through two recalled turns and a `/tan`; `beforeClone` runs after the
 * dispatch copied the parent's prompt and before the clone session starts.
 */
async function supermemoryTan(beforeClone?: (parent: AgentSession) => void) {
	using dir = TempDir.createSync("omp-tan-supermemory-recall-");
	const auth = await AuthStorage.create(dir.join("auth.db"));
	auth.keys.setRuntime("muse-code", "test-key");
	const saved = {
		key: Bun.env.SUPERMEMORY_API_KEY,
		url: Bun.env.SUPERMEMORY_BASE_URL,
		namespace: Bun.env.SUPERMEMORY_NAMESPACE,
	};
	Bun.env.SUPERMEMORY_API_KEY = "sm-synthetic-tan-key";
	Bun.env.SUPERMEMORY_BASE_URL = "http://127.0.0.1:9";
	delete Bun.env.SUPERMEMORY_NAMESPACE;
	const recalls: string[] = [];
	const serve = (input: string | URL | Request) => {
		const { pathname } = new URL(String(input));
		if (pathname.endsWith("/profile") || pathname.endsWith("/search")) recalls.push(pathname);
		if (pathname.endsWith("/profile")) return Response.json({ profile: { static: [], dynamic: [] } });
		if (pathname.endsWith("/search")) return Response.json({ results: [{ id: "m1", memory: MEMORY }] });
		return Response.json({ id: "d", status: "queued" });
	};
	vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(serve));
	const systemPrompts: string[][] = [];
	mockSessionStream("alpha-7", (_model, context) => {
		systemPrompts.push([...(context.systemPrompt ?? [])]);
	});
	const parentStarted = Promise.withResolvers<void>();
	const cloneStarted = Promise.withResolvers<void>();
	const realStart = supermemoryBackend.start;
	vi.spyOn(supermemoryBackend, "start").mockImplementation(async options => {
		await realStart.call(supermemoryBackend, options);
		(options.session.sessionId.includes(":tan:") ? cloneStarted : parentStarted).resolve();
	});
	const settings = Settings.isolated({
		"marketplace.autoUpdate": "off",
		"compaction.enabled": false,
		"task.enableLsp": false,
		"memory.backend": "supermemory",
		"supermemory.autoRetain": false,
	});
	try {
		const parent = await createParent(dir, auth, settings);
		try {
			await parentStarted.promise;
			await parent.prompt("Where is the deploy host?");
			await parent.prompt("And which host serves staging?");
			const parentPrompt = systemPrompts.at(-1)!;
			expect(parentPrompt.join("\n").split(MEMORY)).toHaveLength(2);
			const recallsBeforeClone = recalls.length;

			const requestsBeforeClone = systemPrompts.length;
			await runTan(
				parent,
				"Check the deploy host",
				() => cloneStarted.promise,
				beforeClone && (() => beforeClone(parent)),
			);
			return {
				parentPrompt,
				clonePrompt: systemPrompts[requestsBeforeClone],
				newRecalls: recalls.length - recallsBeforeClone,
			};
		} finally {
			await parent.dispose();
		}
	} finally {
		auth.close();
		for (const [name, value] of [
			["SUPERMEMORY_API_KEY", saved.key],
			["SUPERMEMORY_BASE_URL", saved.url],
			["SUPERMEMORY_NAMESPACE", saved.namespace],
		] as const) {
			if (value === undefined) delete Bun.env[name];
			else Bun.env[name] = value;
		}
	}
}

it("sends the parent's Supermemory-recalled system prompt unchanged from a /tan clone, without a fresh lookup", async () => {
	const { parentPrompt, clonePrompt, newRecalls } = await supermemoryTan();
	expect(clonePrompt).toEqual(parentPrompt);
	expect(newRecalls).toBe(0);
});

it("keeps the recall copied at /tan dispatch delivered when the parent resets its conversation before the clone starts", async () => {
	const { parentPrompt, clonePrompt, newRecalls } = await supermemoryTan(parent =>
		parent.getSupermemorySessionState()?.resetConversationTracking(),
	);
	expect(clonePrompt).toEqual(parentPrompt);
	expect(newRecalls).toBe(0);
});
