/**
 * In `per-project-tagged` scoping a retain and a recall carry `project:<name>`, where `<name>` is the
 * repository that holds the directory the session runs in. A pod lays a repository out as a shared
 * checkout under a repositories root (`repos/github.com/<owner>/<repo>`) with a workspace of it per
 * issue (`workspaces/<owner>/<repo>/<key>`), a git worktree that also holds a `.jj/repo` pointer to
 * the checkout's store. The rows run that layout through the backend: `hindsightBackend.start` over a
 * session in a real `SessionManager`, with the bank's calls spied.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { hindsightBackend } from "@oh-my-pi/pi-coding-agent/hindsight/backend";
import { HindsightApi, type RecallOptions, type RetainOptions } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import type { HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import type { AgentSessionEventListener } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { $ } from "bun";

/** Owner of every repository of the layout. */
const OWNER = "acme";
/** The issue key that names each workspace. */
const KEY = "key-1";

/** A fixed author and committer, and no user or system git config, so the host's config cannot sign or hook. */
const GIT_ENV = {
	...process.env,
	GIT_AUTHOR_NAME: "Test User",
	GIT_AUTHOR_EMAIL: "test@example.com",
	GIT_COMMITTER_NAME: "Test User",
	GIT_COMMITTER_EMAIL: "test@example.com",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_TERMINAL_PROMPT: "0",
};

async function git(...args: string[]): Promise<void> {
	await $`git ${args}`.env(GIT_ENV).quiet();
}

/** One repository of the layout: its shared checkout and the issue workspace of it. */
class Repository {
	/** `<root>/repos/github.com/<owner>/<name>`. */
	readonly checkout: string;
	/** `<root>/workspaces/<owner>/<name>/<key>`. */
	readonly workspace: string;

	constructor(
		root: string,
		readonly name: string,
	) {
		this.checkout = path.join(root, "repos", "github.com", OWNER, name);
		this.workspace = path.join(root, "workspaces", OWNER, name, KEY);
	}

	/** The checkout with one commit and a `.jj/repo` store directory, and its workspace on a new branch. */
	async create(): Promise<void> {
		await fs.mkdir(path.join(this.checkout, ".jj", "repo"), { recursive: true });
		await git("init", "-q", this.checkout);
		await git("-C", this.checkout, "commit", "--allow-empty", "-qm", "init");
		await fs.mkdir(path.dirname(this.workspace), { recursive: true });
		await git("-C", this.checkout, "worktree", "add", "-q", this.workspace, "-b", KEY);
		await this.#writeStorePointer();
	}

	/** The workspace is gone: its worktree is removed and its directory deleted. */
	async remove(): Promise<void> {
		await git("-C", this.checkout, "worktree", "remove", "--force", this.workspace);
		await fs.rm(this.workspace, { recursive: true, force: true });
	}

	/** The workspace made again from its branch, as a new pod makes it. */
	async rebuild(): Promise<void> {
		await git("-C", this.checkout, "worktree", "add", "-q", this.workspace, KEY);
		await this.#writeStorePointer();
	}

	/** `.jj/repo` of the workspace names the checkout's store relative to the workspace's `.jj`. */
	async #writeStorePointer(): Promise<void> {
		await Bun.write(
			path.join(this.workspace, ".jj", "repo"),
			`../../../../../repos/github.com/${OWNER}/${this.name}/.jj/repo`,
		);
	}
}

/** The bank: logs the tags of each retain and each recall, in the order they arrive. */
class Bank {
	readonly retains: (string[] | undefined)[] = [];
	readonly recalls: (string[] | undefined)[] = [];
	#retainArrival = Promise.withResolvers<void>();

	constructor() {
		vi.spyOn(HindsightApi.prototype, "createBank").mockResolvedValue({});
		vi.spyOn(HindsightApi.prototype, "listMentalModels").mockResolvedValue({ items: [] });
		vi.spyOn(HindsightApi.prototype, "retain").mockImplementation(
			async (_bankId: string, _content: string, options?: RetainOptions) => {
				this.retains.push(options?.tags);
				this.#retainArrival.resolve();
				return {};
			},
		);
		vi.spyOn(HindsightApi.prototype, "recall").mockImplementation(
			async (_bankId: string, _query: string, options?: RecallOptions) => {
				this.recalls.push(options?.tags);
				return { results: [] };
			},
		);
	}

	/** Resolves when the next retain arrives. */
	nextRetain(): Promise<void> {
		this.#retainArrival = Promise.withResolvers<void>();
		return this.#retainArrival.promise;
	}
}

/**
 * How long a turn waits for its retain, so that a call that never comes fails the row on an
 * assertion. The bound is real time: the retain comes from the state's own async work, which no
 * fake clock drives, and the turn goes on as soon as the call arrives.
 */
const ARRIVAL_BOUND_MS = 2_000;

/** Each `Bun.sleep(0)` drains the microtasks a retain chains after the bank answers it. */
async function settle(): Promise<void> {
	for (let i = 0; i < 5; i++) await Bun.sleep(0);
}

/** A session in the shape `hindsightBackend.start` reads, over a real `SessionManager`. */
class FakeSession {
	readonly sessionId: string;
	readonly memoryEnabled = true;
	readonly refreshBaseSystemPrompt = vi.fn().mockResolvedValue(undefined);
	readonly withdrawMemoryRecall = vi.fn().mockResolvedValue(undefined);
	// The backend binds its client's `/pause` holds to the session's disposal.
	readonly isDisposed = false;
	readonly #listeners = new Set<AgentSessionEventListener>();
	#hindsightState: HindsightSessionState | undefined;

	constructor(
		readonly sessionManager: SessionManager,
		readonly settings: Settings,
	) {
		this.sessionId = sessionManager.getSessionId();
	}

	subscribe(listener: AgentSessionEventListener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	emitNotice(): void {}

	async settleMemoryBackend(): Promise<void> {}

	getHindsightSessionState(): HindsightSessionState | undefined {
		return this.#hindsightState;
	}

	getXdevToolEntries(): { name: string; summary: string }[] {
		return [];
	}

	setHindsightSessionState(state: HindsightSessionState | undefined): HindsightSessionState | undefined {
		const previous = this.#hindsightState;
		this.#hindsightState = state;
		return previous;
	}

	addDisposer(): void {}

	emit(event: Parameters<AgentSessionEventListener>[0]): void {
		// oxlint-disable-next-line unicorn/no-useless-spread -- listeners may change during dispatch
		for (const l of [...this.#listeners]) l(event);
	}
}

/** One omp process: the Hindsight backend started over the session in `sessionManager`. */
class OmpProcess {
	readonly session: FakeSession;
	#exited = false;

	private constructor(
		readonly sessionManager: SessionManager,
		settings: Settings,
		readonly bank: Bank,
	) {
		this.session = new FakeSession(sessionManager, settings);
	}

	static async start(sessionManager: SessionManager, settings: Settings, bank: Bank): Promise<OmpProcess> {
		const running = new OmpProcess(sessionManager, settings, bank);
		processes.push(running);
		await hindsightBackend.start({
			session: running.session as never,
			settings,
			modelRegistry: {} as never,
			agentDir: getAgentDir(),
			taskDepth: 0,
		});
		return running;
	}

	/** A user message and its reply, then the run's `agent_end` and the retain it starts. */
	async turn(text: string): Promise<void> {
		this.sessionManager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
		this.sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: `reply to ${text}` }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "test",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});
		const retained = this.bank.nextRetain();
		this.session.emit({ type: "agent_end", messages: [] });
		const arrived = await Promise.race([retained.then(() => true), Bun.sleep(ARRIVAL_BOUND_MS).then(() => false)]);
		expect(arrived ? "the turn's retain" : "the turn's retain never arrived").toBe("the turn's retain");
		await settle();
	}

	/**
	 * The first-turn recall of the next prompt. The preparation is not committed, so the session
	 * stores no recall to reuse and each first-turn recall reaches the bank.
	 */
	async recall(promptText: string): Promise<void> {
		await hindsightBackend.beforeAgentStartPrompt?.(this.session as never, promptText);
	}

	/** Ends the process: the Hindsight state is disposed and the session file written and closed. */
	async exit(): Promise<void> {
		if (this.#exited) return;
		this.#exited = true;
		this.session.setHindsightSessionState(undefined)?.dispose();
		await this.sessionManager.flush();
		await this.sessionManager.close();
	}
}

const processes: OmpProcess[] = [];
let agentDir: TempDir;
let originalAgentDir: string;
let root: TempDir;

beforeEach(async () => {
	resetSettingsForTest();
	originalAgentDir = getAgentDir();
	agentDir = await TempDir.create("@hindsight-project-tag-agent-");
	setAgentDir(agentDir.path());
	root = await TempDir.create("@hindsight-project-tag-");
});

afterEach(async () => {
	for (const running of processes.splice(0)) await running.exit();
	vi.restoreAllMocks();
	setAgentDir(originalAgentDir);
	await root.remove();
	await agentDir.remove();
});

function hindsightSettings(): Settings {
	return Settings.isolated({
		"memory.backend": "hindsight",
		"hindsight.apiUrl": "http://127.0.0.1:1",
		"hindsight.scoping": "per-project-tagged",
		"hindsight.retainEveryNTurns": 1,
	});
}

async function repositories(): Promise<{ alpha: Repository; beta: Repository }> {
	const alpha = new Repository(root.path(), "alpha");
	const beta = new Repository(root.path(), "beta");
	await alpha.create();
	await beta.create();
	return { alpha, beta };
}

describe("Hindsight project tag in a pod's workspace layout", () => {
	it("a workspace keeps its repository's tag after the pod rebuilds it and the session resumes in it", async () => {
		const bank = new Bank();
		const settings = hindsightSettings();
		const { alpha, beta } = await repositories();
		const sessionDir = agentDir.join("sessions");

		const first = await OmpProcess.start(SessionManager.create(alpha.workspace, sessionDir), settings, bank);
		await first.turn("what does the build of this workspace need");
		await first.recall("which tests cover the build");
		const file = first.sessionManager.getSessionFile();
		await first.exit();

		const subdirectory = path.join(alpha.workspace, "packages", "x");
		await fs.mkdir(subdirectory, { recursive: true });
		const nested = await OmpProcess.start(SessionManager.create(subdirectory, sessionDir), settings, bank);
		await nested.turn("what does this package export");
		await nested.recall("which callers use the export");
		await nested.exit();

		await alpha.remove();
		await alpha.rebuild();

		if (!file) throw new Error("the first session wrote no file");
		const reopened = await SessionManager.open(file, sessionDir, undefined, { initialCwd: beta.workspace });
		const resumed = await OmpProcess.start(reopened, settings, bank);
		await resumed.turn("go on with the build of this workspace");
		await resumed.recall("what is left of the build");
		const cwd = reopened.getCwd();
		await resumed.exit();

		const tag = ["project:alpha"];
		expect({ cwd, retains: bank.retains, recalls: bank.recalls }).toEqual({
			cwd: alpha.workspace,
			retains: [tag, tag, tag],
			recalls: [tag, tag, tag],
		});
	});

	it("a session resumed in another repository's workspace, when its header's directory is gone, retains and recalls under that repository's tag", async () => {
		const bank = new Bank();
		const settings = hindsightSettings();
		const { alpha, beta } = await repositories();
		const sessionDir = agentDir.join("sessions");

		const first = await OmpProcess.start(SessionManager.create(alpha.workspace, sessionDir), settings, bank);
		await first.turn("what does the build of this workspace need");
		const file = first.sessionManager.getSessionFile();
		await first.exit();

		await alpha.remove();

		if (!file) throw new Error("the first session wrote no file");
		const reopened = await SessionManager.open(file, sessionDir, undefined, { initialCwd: beta.workspace });
		const resumed = await OmpProcess.start(reopened, settings, bank);
		await resumed.turn("go on with the build in this workspace");
		await resumed.recall("what is left of the build");
		const cwd = reopened.getCwd();
		await resumed.exit();

		expect({ cwd, retains: bank.retains, recalls: bank.recalls }).toEqual({
			cwd: beta.workspace,
			retains: [["project:alpha"], ["project:beta"]],
			recalls: [["project:beta"]],
		});
	});
});
