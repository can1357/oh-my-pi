import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import { RpcClosedError } from "../../src/thread/rpc";
import { RemoteArtifactManager } from "../../src/thread/services/runtime-remote";
import { AgentProtocolHandler } from "../../src/internal-urls/agent-protocol";
import { sessionResolveContext } from "../../src/internal-urls/context";
import { InternalUrlRouter } from "../../src/internal-urls/router";
import { resetRegisteredArtifactDirsForTests } from "../../src/internal-urls/registry-helpers";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { AgentSession } from "../../src/session/agent-session";
import { ArtifactManager } from "../../src/session/artifacts";
import { FileSessionStorage } from "../../src/session/session-storage";
import { attachIrcWakeTurnMonitor } from "../../src/task/executor";
import { fakeSession, taskAgent } from "../helpers/ucodingagen9";

afterEach(() => {
	AgentRegistry.resetGlobalForTests();
	resetRegisteredArtifactDirsForTests();
});

class SubclassedFileStorage extends FileSessionStorage {}

function registerRoot(dir: TempDir) {
	const sessionFile = dir.join("session.jsonl");
	const artifacts = sessionFile.slice(0, -6);
	const manager = new ArtifactManager(path.join(artifacts, "local"), artifacts);
	const fakeSession = { sessionManager: { getArtifactsDir: () => manager.sessionDir } } as unknown as AgentSession;
	const registry = AgentRegistry.global();
	registry.register({ id: "Main", displayName: "main", kind: "main", session: fakeSession, sessionFile });
	return { rootArtifactsDir: artifacts, fakeSession, registry };
}

it("agent:// resolves a depth-2 subagent's .md output while its session is live and artifact-manager-adopted", async () => {
	await using dir = TempDir.createSync("omp-nested-agent-repro-");
	const { rootArtifactsDir, fakeSession, registry } = registerRoot(dir);

	// A depth-1 subagent's OWN children are written under its own
	// sessionFile.slice(0, -6) (task/index.ts), i.e. one level deeper.
	const midSessionFile = path.join(rootArtifactsDir, "CodexDeepDive.jsonl");
	const midOwnArtifactsDir = midSessionFile.slice(0, -6);
	await fs.mkdir(midOwnArtifactsDir, { recursive: true });

	const grandchildId = "CodexDeepDive.GraphStore";
	const grandchildSessionFile = path.join(midOwnArtifactsDir, `${grandchildId}.jsonl`);
	await Bun.write(path.join(midOwnArtifactsDir, `${grandchildId}.md`), "full report content");

	registry.register({
		id: "CodexDeepDive",
		displayName: "sub",
		kind: "sub",
		parentId: "Main",
		session: fakeSession,
		sessionFile: midSessionFile,
	});
	registry.register({
		id: grandchildId,
		displayName: "sub",
		kind: "sub",
		parentId: "CodexDeepDive",
		session: fakeSession,
		sessionFile: grandchildSessionFile,
	});

	const resource = await new AgentProtocolHandler().resolve(new URL(`agent://${grandchildId}`) as never);
	expect(resource.content).toBe("full report content");
});

it("agent:// nested child is the dotted host; a slash on the parent is a JSON path, never a hierarchy hop", async () => {
	await using dir = TempDir.createSync("omp-nested-agent-repro-");
	const { rootArtifactsDir, fakeSession, registry } = registerRoot(dir);

	// Parent subagent adopts the root ArtifactManager; its own children are
	// written one level deeper under its sessionFile-derived dir, dot-qualified.
	const parentSessionFile = path.join(rootArtifactsDir, "Parent.jsonl");
	const parentOwnDir = parentSessionFile.slice(0, -6);
	await fs.mkdir(parentOwnDir, { recursive: true });
	await Bun.write(path.join(parentOwnDir, "Parent.Child.md"), "child capsule");
	// Parent output may be in the root dir; the nested child must still win.
	await Bun.write(path.join(rootArtifactsDir, "Parent.md"), JSON.stringify({ Child: "parent json field" }));

	registry.register({
		id: "Parent",
		displayName: "sub",
		kind: "sub",
		parentId: "Main",
		session: fakeSession,
		sessionFile: parentSessionFile,
	});

	const handler = new AgentProtocolHandler();
	const dotted = await handler.resolve(new URL("agent://Parent.Child") as never);
	expect(dotted.content).toBe("child capsule");
	expect(dotted.contentType).toBe("text/markdown");
	// The slash never hops the hierarchy: it extracts `Child` from Parent.md.
	const slash = await handler.resolve(new URL("agent://Parent/Child") as never);
	expect(slash.content).toBe("parent json field");
});

async function runSharedRootCase({
	shared,
	custom,
	throwing,
}: {
	shared: boolean;
	custom: boolean;
	throwing: boolean;
}) {
	await using dir = TempDir.createSync("omp-agent-continuation-");
	const { rootArtifactsDir, registry } = registerRoot(dir);
	const transcript = path.join(rootArtifactsDir, "Reader.jsonl");
	await Bun.write(`${rootArtifactsDir}.jsonl`, "");
	const storage = new SubclassedFileStorage();
	const foreignStorage = new SubclassedFileStorage();
	const initial = shared ? rootArtifactsDir : dir.join("custom");
	const parent = new ArtifactManager(path.join(initial, "local"), initial);
	const disconnected = new RemoteArtifactManager({
		id: 1,
		callSync() {
			throw RpcClosedError.forLink("parent");
		},
		call() {
			throw RpcClosedError.forLink("parent");
		},
		notify() {
			throw RpcClosedError.forLink("parent");
		},
	});
	let parentClosed = false;
	const reader = fakeSession({ extra: { setIrcWakeTurnObserver: () => {} } }).session;
	reader.sessionManager.getArtifactManager = () => parent;
	reader.sessionManager.getArtifactsDir = () => (parentClosed ? disconnected : parent).sessionDir;
	if (custom) reader.sessionManager.getStorage = () => storage;
	registry.register({
		id: "Reader",
		displayName: "reader",
		kind: "sub",
		parentId: "Main",
		session: reader,
		sessionFile: transcript,
		...(custom ? { sessionStorage: storage } : {}),
	});
	attachIrcWakeTurnMonitor(reader, { id: "Reader", agent: taskAgent, artifactsDir: rootArtifactsDir });
	if (custom) {
		await fs.mkdir(path.join(rootArtifactsDir, "Reader"), { recursive: true });
		await Bun.write(path.join(rootArtifactsDir, "Reader", "Reader.Nested.md"), "nested report");
		registry.register({
			id: "Reader.Nested",
			displayName: "nested",
			kind: "sub",
			parentId: "Reader",
			session: reader,
			sessionFile: path.join(rootArtifactsDir, "Reader", "Reader.Nested.jsonl"),
			sessionStorage: storage,
		});
		const foreignDir = dir.join("foreign");
		await fs.mkdir(foreignDir, { recursive: true });
		await Bun.write(path.join(foreignDir, "Foreign.md"), "foreign report");
		registry.register({
			id: "Foreign",
			displayName: "foreign",
			kind: "sub",
			parentId: "Main",
			session: reader,
			sessionFile: path.join(foreignDir, "Foreign.jsonl"),
			sessionStorage: foreignStorage,
		});
	}
	const baseContext = sessionResolveContext({
		cwd: dir.path(),
		hasUI: false,
		settings: Settings.isolated(),
		taskDepth: 1,
		getSessionFile: () => transcript,
		getAgentSession: () => reader,
		getArtifactsDir: () => reader.sessionManager.getArtifactsDir(),
		getArtifactManager: () => parent,
		getSessionSpawns: () => "*",
	});
	const context = custom ? { ...baseContext, sessionStorage: storage, agentRegistry: registry } : baseContext;

	const next = dir.join("next");
	await Bun.write(path.join(rootArtifactsDir, "Worker.md"), "original report");
	await Bun.write(path.join(rootArtifactsDir, "Worker.json"), '{"answer":"original"}');
	parent.adoptContinuation(path.join(next, "local"), next, Promise.resolve());
	await Bun.write(path.join(next, "Worker.md"), "revised report");
	await Bun.write(path.join(next, "Worker.json"), '{"answer":"revised"}');
	if (throwing) {
		parentClosed = true;
		Object.defineProperty(parent, "sessionDir", {
			get() {
				throw new Error("remote parent closed");
			},
		});
	}
	const follows = shared && !throwing;

	const handler = new AgentProtocolHandler();
	const url = new URL("agent://Worker") as never;
	const field = new URL("agent://Worker/answer") as never;
	expect(await handler.locate(url, context)).toBe(path.join(follows ? next : rootArtifactsDir, "Worker.md"));
	expect((await handler.resolve(url, context)).content).toBe(follows ? "revised report" : "original report");
	expect((await handler.resolve(field, context)).content).toBe(follows ? "revised" : "original");
	if (follows) {
		const latest = dir.join("latest");
		const copy = Promise.withResolvers<void>();
		parent.adoptContinuation(path.join(latest, "local"), latest, copy.promise);
		const started = Promise.withResolvers<void>();
		const ready = parent.waitForReady.bind(parent);
		parent.waitForReady = () => {
			started.resolve();
			return ready();
		};
		const locating = handler.locate(url, context);
		const resolving = handler.resolve(field, context);
		try {
			await Promise.race([started.promise, locating]);
			await fs.cp(next, latest, { recursive: true });
		} finally {
			copy.resolve();
		}
		expect(await locating).toBe(path.join(latest, "Worker.md"));
		expect((await resolving).content).toBe("revised");
		expect((await handler.resolve(url, context)).content).toBe("revised report");
		await Bun.write(path.join(latest, "Old.json"), JSON.stringify({ answer: "wrong directory" }));
		await Bun.write(path.join(rootArtifactsDir, "Old.md"), "report with a separate payload");
		await Bun.write(path.join(rootArtifactsDir, "Old.json"), JSON.stringify({ answer: "accepted" }));
		expect((await handler.resolve(new URL("agent://Old/answer") as never, context)).content).toBe("accepted");
	}
	if (custom) {
		expect(
			(await handler.resolve(field, { sessionFile: transcript, sessionStorage: storage, agentRegistry: registry }))
				.content,
		).toBe("original");
		expect((await handler.resolve(new URL("agent://Reader.Nested") as never, context)).content).toBe("nested report");
		await expect(handler.resolve(new URL("agent://Foreign") as never, context)).rejects.toThrow("Not found: Foreign");
	} else {
		expect((await handler.resolve(field, { sessionFile: transcript })).content).toBe("original");
	}
}

it.each([
	[true, false],
	[true, true],
	[false, false],
	[false, true],
])("agent:// parent continuation for a shared launch root (shared: %s, custom storage: %s)", async (shared, custom) => {
	await runSharedRootCase({ shared, custom, throwing: false });
});

it.each([false, true])(
	"agent:// falls back to the pinned root when the bound parent sessionDir throws (custom storage: %s)",
	async custom => {
		await runSharedRootCase({ shared: true, custom, throwing: true });
	},
);

it("agent:// path form extracts JSON by key and array index", async () => {
	await using dir = TempDir.createSync("omp-nested-agent-repro-");
	const { rootArtifactsDir } = registerRoot(dir);
	await Bun.write(
		path.join(rootArtifactsDir, "Worker.md"),
		JSON.stringify({ result: { ok: true }, reports: [{ data: "first report" }] }),
	);

	const handler = new AgentProtocolHandler();
	const extracted = await handler.resolve(new URL("agent://Worker/result") as never);
	expect(extracted.contentType).toBe("application/json");
	expect(JSON.parse(extracted.content)).toEqual({ ok: true });
	// Numeric segments index arrays; a string leaf reads as prose.
	const indexed = await handler.resolve(new URL("agent://Worker/reports/0/data") as never);
	expect(indexed.contentType).toBe("text/markdown");
	expect(indexed.content).toBe("first report");
	// A missing key yields `undefined`, not a crash or the whole document.
	const missing = await handler.resolve(new URL("agent://Worker/reports/5/data") as never);
	expect(missing.content).toBe("null");
});

it("agent:// path extraction prefers the <id>.json sidecar over the markdown body", async () => {
	await using dir = TempDir.createSync("omp-nested-agent-repro-");
	const { rootArtifactsDir } = registerRoot(dir);
	// Non-JSON body proves the fallback path could not have produced the answer.
	await Bun.write(path.join(rootArtifactsDir, "Worker.md"), "schema_violation summary text");
	await Bun.write(path.join(rootArtifactsDir, "Worker.json"), JSON.stringify({ summary: "ok", count: 7 }));

	const handler = new AgentProtocolHandler();
	const resource = await handler.resolve(new URL("agent://Worker/count") as never);
	expect(resource.contentType).toBe("application/json");
	expect(JSON.parse(resource.content)).toBe(7);
	expect(resource.sourcePath?.endsWith("Worker.json")).toBe(true);

	// A bare id keeps serving the markdown body, never the sidecar.
	const bare = await handler.resolve(new URL("agent://Worker") as never);
	expect(bare.contentType).toBe("text/markdown");
	expect(bare.content).toBe("schema_violation summary text");

	// A corrupt sidecar falls back to <id>.md instead of surfacing its own parse error.
	await Bun.write(path.join(rootArtifactsDir, "Worker.json"), "{not json");
	await expect(handler.resolve(new URL("agent://Worker/count") as never)).rejects.toThrow(/Worker is not valid JSON/);
});

it("agent:// marks a published output as the previous run while the agent streams a newer turn", async () => {
	await using dir = TempDir.createSync("omp-nested-agent-repro-");
	const { rootArtifactsDir, fakeSession, registry } = registerRoot(dir);
	const published = JSON.stringify({ status: "partial", summary: "run budget ran out" });
	await Bun.write(path.join(rootArtifactsDir, "Visuals.md"), published);

	const wokenSession = { ...fakeSession, isStreaming: true, runStartedAt: Date.now() } as AgentSession;
	registry.register({ id: "Visuals", displayName: "sub", kind: "sub", parentId: "Main", session: wokenSession });

	const handler = new AgentProtocolHandler();
	const whileRunning = await handler.resolve(new URL("agent://Visuals") as never);
	expect(whileRunning.content).toStartWith("> `Visuals` is running a newer turn.");
	expect(whileRunning.content).toContain("PREVIOUS run");
	expect(whileRunning.content.endsWith(published)).toBe(true);
	// `read` reads a located file directly, skipping resolve(): a superseded
	// output must route as a resource so the banner reaches the reader.
	const router = InternalUrlRouter.instance();
	expect((await router.target("agent://Visuals"))?.kind).toBe("resource");
	// JSON-path reads stay machine-parseable.
	const field = await handler.resolve(new URL("agent://Visuals/status") as never);
	expect(field.content).toBe("partial");

	// Once the turn ends, the file is the current result again.
	registry.setStatus("Visuals", "idle");
	const settled = await handler.resolve(new URL("agent://Visuals") as never);
	expect(settled.content).toBe(published);
	expect((await router.target("agent://Visuals"))?.kind).toBe("file");
});

it("does not list peer instances to a subagent with peer messaging off (#20963)", async () => {
	const handler = new AgentProtocolHandler();
	const peers = (peerMessaging: boolean, identity: { taskDepth: number; advisor?: boolean } = { taskDepth: 1 }) => {
		const settings = Settings.isolated({ "task.crossInstance": true, "task.peerMessaging": peerMessaging });
		return handler.resolve(new URL("agent://peers") as never, { session: { settings, ...identity } } as never).then(
			resource => resource.content,
			(error: Error) => error.message,
		);
	};
	expect(await peers(true)).toContain("No other omp instances");
	expect(await peers(false)).not.toContain("No other omp instances");
	// An advisor shares the primary's depth 0 but is a subagent all the same.
	expect(await peers(false, { taskDepth: 0, advisor: true })).not.toContain("No other omp instances");
	expect(await peers(false, { taskDepth: 0 })).toContain("No other omp instances");
});

it("leaves out the messaging guidance when the session cannot message other agents (#20963)", () => {
	const handler = new AgentProtocolHandler();
	const host = {
		skillUriAccess: false,
		ruleCount: 0,
		securityEnabled: false,
		settingsApproval: false,
		subagent: true,
	};
	expect(handler.promptDoc(host)).toContain("write = message");
	expect(handler.promptDoc({ ...host, crossInstanceAgents: true })).toContain("agent://peers");
	const quiet = handler.promptDoc({ ...host, crossInstanceAgents: true, agentMessaging: false });
	expect(quiet).not.toContain("write = message");
	expect(quiet).not.toContain("agent://peers");
	expect(quiet).toContain("latest completed output");
});
