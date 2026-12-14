import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse, type MockResponseSource } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { MergeConflictWatcher } from "@oh-my-pi/pi-coding-agent/session/merge-conflict-notice";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { addUnmergedPath } from "../helpers/unmerged-index";

let tempDir: string;

beforeEach(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "merge-notice-"));
});

afterEach(async () => {
	await removeWithRetries(tempDir);
});

/** Runs git in `cwd`; a non-zero exit returns its code instead of throwing. */
async function gitCode(cwd: string, ...args: string[]): Promise<number> {
	const proc = Bun.spawn(["git", ...args], { cwd, stdout: "ignore", stderr: "ignore" });
	return proc.exited;
}

async function git(cwd: string, ...args: string[]): Promise<void> {
	const code = await gitCode(cwd, ...args);
	if (code !== 0) throw new Error(`git ${args.join(" ")} failed (${code})`);
}

/** A repository whose `topic` branch conflicts when merged into `main`. */
async function conflictedRepo(): Promise<string> {
	const root = path.join(tempDir, "repo");
	await fs.mkdir(root, { recursive: true });
	await git(root, "init", "-q", "-b", "main");
	await git(root, "config", "user.name", "Test");
	await git(root, "config", "user.email", "test@example.com");
	await Bun.write(path.join(root, "shared.txt"), "base\n");
	await git(root, "add", "-A");
	await git(root, "commit", "-qm", "base");
	await git(root, "checkout", "-q", "-b", "topic");
	await Bun.write(path.join(root, "shared.txt"), "topic\n");
	await git(root, "commit", "-qam", "topic");
	await git(root, "checkout", "-q", "main");
	await Bun.write(path.join(root, "shared.txt"), "main\n");
	await git(root, "commit", "-qam", "main");
	return root;
}

describe("MergeConflictWatcher", () => {
	it("announces once per conflicted episode", async () => {
		const root = await conflictedRepo();
		const watcher = new MergeConflictWatcher(() => root);
		expect(await watcher.check()).toBeUndefined();

		await gitCode(root, "merge", "topic");
		const first = await watcher.check();
		expect(first).toContain("read merge://");
		expect(first).toContain("merge");
		expect(first).toContain("1 unresolved path(s)");
		expect(first).toContain("git merge --continue");

		expect(await watcher.check()).toBeUndefined();
		await git(root, "add", "shared.txt");
		expect(await watcher.check()).toBeUndefined();
		await git(root, "commit", "-qm", "merged");
		// A new conflicted episode announces again.
		await git(root, "checkout", "-q", "-b", "topic2", "main");
		await Bun.write(path.join(root, "shared.txt"), "topic2\n");
		await git(root, "commit", "-qam", "topic2");
		await git(root, "checkout", "-q", "main");
		await Bun.write(path.join(root, "shared.txt"), "main2\n");
		await git(root, "commit", "-qam", "main2");
		await gitCode(root, "merge", "topic2");
		expect(await watcher.check()).toContain("read merge://");
	});

	it("announces unresolved paths merge:// cannot address without sending the agent to merge://", async () => {
		const root = await conflictedRepo();
		await gitCode(root, "merge", "topic");
		await Bun.write(path.join(root, "shared.txt"), "resolved\n");
		await git(root, "add", "shared.txt");
		// Every path merge:// can name is resolved; one it cannot name (not valid UTF-8) is not.
		await addUnmergedPath(root, Buffer.from("caf\u00E9.txt", "latin1"));

		const notice = await new MergeConflictWatcher(() => root).check();
		expect(notice).toContain("A merge is in progress with 1 unresolved path(s)");
		expect(notice).toContain("have names that are not valid UTF-8");
		expect(notice).not.toContain("read merge://");
	});

	it("stays silent outside a repository", async () => {
		const empty = path.join(tempDir, "empty");
		await fs.mkdir(empty, { recursive: true });
		expect(await new MergeConflictWatcher(() => empty).check()).toBeUndefined();
	});
});

const commandSchema = type({ command: type("string") });

/** Where the fake `bash` tool runs its command; each test points it at its repository. */
let bashCwd = "";

/** A `bash` tool that runs the real command in `bashCwd`. */
const realBashTool: AgentTool<typeof commandSchema, unknown> = {
	name: "bash",
	label: "Bash",
	description: "Run a shell command",
	parameters: commandSchema,
	async execute(_toolCallId, params) {
		const proc = Bun.spawn(["sh", "-c", params.command], { cwd: bashCwd, stdout: "ignore", stderr: "ignore" });
		const exitCode = await proc.exited;
		return { content: [{ type: "text", text: `exit ${exitCode}` }], details: {} };
	},
};

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** The checkpoint-branch test's harness, on a session rooted at the repository. */
async function createSession(repoRoot: string, responses: MockResponseSource) {
	const authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("mock", "test-key");
	cleanups.push(() => authStorage.close());
	const sessionManager = SessionManager.inMemory(repoRoot);
	const mock = createMockModel({ responses });
	const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": false,
		"todo.reminders": false,
	});
	settings.setModelRole("default", `${mock.provider}/${mock.id}`);
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock, systemPrompt: ["Test"], tools: [realBashTool as AgentTool], messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		}),
		sessionManager,
		settings,
		modelRegistry,
		toolRegistry: new Map([[realBashTool.name, realBashTool as AgentTool]]),
	});
	cleanups.push(() => session.dispose());
	return session;
}

const bashTurn = (command: string): MockResponse => ({
	content: [{ type: "toolCall", id: `bash-${command}`, name: "bash", arguments: { command } }],
	stopReason: "toolUse",
});
const DONE: MockResponse = { content: ["DONE"], stopReason: "stop" };

describe("AgentSession merge conflict notice", () => {
	it("fires once for a conflicted merge and not again while it stays conflicted", async () => {
		const root = await conflictedRepo();
		bashCwd = root;
		const session = await createSession(root, [bashTurn("git merge topic || true"), DONE]);
		await session.prompt("merge the branch");
		// The notice is delivered asynchronously after the bash result; no public
		// promise exposes that delivery, so poll the observable message briefly
		// (real integration timing — deterministic time control cannot see it).
		for (let attempt = 0; attempt < 50; attempt++) {
			if (
				session.messages.some(
					message => message.role === "custom" && message.customType === "merge-conflicts-notice",
				)
			) {
				break;
			}
			await Bun.sleep(20);
		}
		const notices = session.messages.filter(
			(message): message is Extract<(typeof session.messages)[number], { role: "custom" }> =>
				message.role === "custom" && message.customType === "merge-conflicts-notice",
		);
		expect(notices).toHaveLength(1);
		const content = notices[0]?.content ?? "";
		expect(content).toContain("read merge://");
		expect(content).toContain("1 unresolved path(s)");
	});
});
