/**
 * Regression (#17945): the global agent registry keeps an earlier session's subagents after `/new`
 * or a session switch, but the Agent Hub roster only lists the current session's tree.
 */
import { afterEach, expect, it } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { createAgentHubRuntime } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import type { AgentHubRemote } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/agent-hub";
import { type AgentRef, AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { copySessionArtifacts } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type MountedHub, mountAgentHub } from "./helpers/agent-hub";

const hubs: MountedHub[] = [];
let dir: TempDir | undefined;
let registry: AgentRegistry;
let inSession: ((ref: AgentRef) => boolean) | undefined;

afterEach(() => {
	for (const hub of hubs.splice(0)) hub.dispose();
	AgentRegistry.resetGlobalForTests();
	dir?.removeSync();
});

const live = {} as AgentSession;
type Status = "parked" | "running" | "idle" | "aborted" | undefined;
/** id, parentId, live session?, status, transcript path under the temp dir; running/idle/aborted refs only with `old`. */
const BASE: [string, string | undefined, boolean, Status, string | undefined][] = [
	["OldParked", undefined, false, "parked", "old/OldParked.jsonl"],
	["OldNested", "OldParked", false, "parked", "old/OldParked/OldNested.jsonl"],
	["NewLive", undefined, true, undefined, "new/NewLive.jsonl"],
	["Memory", undefined, true, undefined, undefined],
	["OldIdle", "OldParked", true, "idle", "old/OldParked/OldIdle.jsonl"],
	["OldAborted", undefined, false, "aborted", "old/OldAborted.jsonl"],
	["OldRunning", undefined, true, "running", "old/OldRunning.jsonl"],
];

/**
 * Render a hub opened on the new session while the registry still holds the old one's tree.
 * `copied`: running/idle/aborted refs' transcripts were forked into the new root. `collision`: the new
 * root holds separately created transcripts under the same agent ids.
 */
async function renderHub(
	options: { remote?: AgentHubRemote; old?: "copied" | "collision"; scans?: boolean } = {},
): Promise<string> {
	dir = TempDir.createSync("@omp-hub-scope-");
	const at = (file: string) => dir!.join(file);
	const newRoot = at("new.jsonl");
	await Bun.write(at("old.jsonl"), "");
	await Bun.write(newRoot, "");
	registry = new AgentRegistry();
	for (const [id, parentId, isLive, status, file] of BASE) {
		if ((status === "running" || status === "idle" || status === "aborted") && !options.old) continue;
		registry.register({
			id,
			displayName: id,
			kind: "sub",
			parentId,
			session: isLive ? live : null,
			status,
			sessionFile: file && at(file),
		});
	}
	if (options.scans) {
		// A security scan's tree lives in the security store, outside both roots; its records name their root session.
		const scan = (id: string, rootSessionId: string, file: string, parentId?: string) =>
			registry.register({
				id,
				displayName: id,
				kind: parentId ? "sub" : "main",
				parentId,
				session: live,
				status: "running",
				sessionFile: at(file),
				history: { rootSessionId },
			});
		scan("NewScan", "new-id", "security/new.jsonl");
		scan("NewReviewer", "new-id", "security/new/NewReviewer.jsonl", "NewScan");
		scan("OldScan", "old-id", "security/old.jsonl");
	}
	if (options.old) {
		// A fork copy keeps the session header id; a separately created transcript gets its own.
		const header = (id: string) =>
			`${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-11-03T00:00:00.000Z", cwd: "/" })}\n`;
		const files = ["OldParked.jsonl", "OldParked/OldIdle.jsonl", "OldAborted.jsonl", "OldRunning.jsonl"];
		for (const file of files) await Bun.write(path.join(at("old"), file), header(`old-${file}`));
		if (options.old === "copied") await copySessionArtifacts(at("old.jsonl"), newRoot);
		else for (const file of files) await Bun.write(path.join(at("new"), file), header(`new-${file}`));
	}
	const runtime = createAgentHubRuntime({
		settings: Settings.isolated(),
		registry,
		remote: options.remote,
		sessionFile: newRoot,
		sessionId: "new-id",
	});
	inSession = runtime.inSession;
	const hub = mountAgentHub({
		...runtime,
		irc: new IrcBus(registry),
		remote: options.remote,
		sessionFile: newRoot,
	});
	hubs.push(hub);
	await hub.handle.persistedReady;
	return hub.text();
}

function expectRoster(text: string, shown: string[], hidden: string[]): void {
	for (const id of shown) expect(text).toContain(id);
	for (const id of hidden) expect(text).not.toContain(id);
}

it("hides subagents persisted under a previous session's root", async () => {
	expectRoster(await renderHub(), ["NewLive", "Memory"], ["OldParked", "OldNested"]);
});

it("lists a security scan's tree that names the current session, wherever its transcripts live", async () => {
	expectRoster(await renderHub({ scans: true }), ["NewScan", "NewReviewer"], ["OldScan"]);
});

it("keeps the host's full roster for a collab guest", async () => {
	const remote: AgentHubRemote = {
		chat: () => {},
		kill: () => {},
		revive: () => {},
		readTranscript: async () => null,
	};
	expectRoster(await renderHub({ remote }), ["NewLive", "Memory", "OldParked", "OldNested"], []);
});

it("keeps running, idle and aborted refs when a fork copied their nested and direct transcripts", async () => {
	expectRoster(
		await renderHub({ old: "copied" }),
		["OldRunning", "OldIdle", "OldAborted", "OldParked"],
		["OldNested"],
	);
});

it("hides running, idle and aborted refs whose id merely collides with the current session's transcripts", async () => {
	expectRoster(await renderHub({ old: "collision" }), [], ["OldRunning", "OldIdle", "OldAborted"]);
});

it("keeps a killed copied agent in scope after a revive reopens it", async () => {
	// Kill, rewind, then an IRC message revives the agent: the reopen swaps in a new ref.
	await renderHub({ old: "copied" });
	const reopened = registry.reopen("OldAborted", registry.get("OldAborted")!);
	expect(reopened).toBeDefined();
	expect(inSession?.(reopened!)).toBe(true);
});
