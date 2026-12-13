import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponseSource } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgRewindFileSnapshots } from "@oh-my-pi/pi-coding-agent/session/workspace-snapshot-settings";
import { SnapshotConflictError } from "@oh-my-pi/pi-coding-agent/session/workspace-snapshots";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { TempDir } from "@oh-my-pi/pi-utils";
const cleanups: Array<() => void> = [];
afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()?.();
});

const writeFileSchema = type({ file: type("string"), body: type("string") });

function toolCallResponse(id: string, name: string, args: Record<string, unknown>) {
	return {
		content: [{ type: "toolCall" as const, id, name, arguments: args }],
		stopReason: "toolUse" as const,
	};
}

async function createSessionHarness(options: {
	responses: MockResponseSource;
	tools?: AgentTool[];
	settingsOverrides?: Record<string, unknown>;
	workdir?: string;
	persistSession?: boolean;
}) {
	const tempDir = TempDir.createSync("@pi-workspace-snapshots-session-");
	const workdir = options.workdir ?? path.join(tempDir.path(), "work");
	await fs.mkdir(workdir, { recursive: true });
	const authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("mock", "test-key");
	cleanups.push(() => {
		authStorage.close();
		tempDir.removeSync();
	});
	const sessionManager = options.persistSession
		? SessionManager.create(workdir, path.join(tempDir.path(), "sessions"))
		: SessionManager.inMemory(workdir);
	const mock = createMockModel({ responses: options.responses });
	const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	const overrides = {
		"compaction.enabled": false,
		"retry.enabled": true,
		"retry.baseDelayMs": 1,
		"retry.maxDelayMs": 10,
		"todo.enabled": false,
		"todo.eager": "default",
		"todo.reminders": false,
		"rewind.fileSnapshots": false,
		...options.settingsOverrides,
	};
	const agentDir = path.join(tempDir.path(), "agent");
	const settings = options.persistSession
		? await Settings.loadIsolated({ cwd: workdir, agentDir, inMemory: true, overrides })
		: Settings.isolated(overrides);
	settings.setModelRole("default", `${mock.provider}/${mock.id}`);
	const tools = options.tools ?? [];
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock, systemPrompt: ["Test"], tools, messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		}),
		sessionManager,
		settings,
		modelRegistry,
		toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
	});
	cleanups.push(() => {
		void session.dispose();
	});
	return { session, mock, workdir, tempDir };
}

describe("Workspace snapshots on AgentSession", () => {
	it("snapshots workspace files before mutating tools and restores them via undoLastWorkspaceTurn with conflict detection", async () => {
		let workdirRef = "";
		const writeTool: AgentTool<typeof writeFileSchema, unknown> = {
			name: "write_disk",
			label: "Write Disk",
			description: "Write a file on disk",
			parameters: writeFileSchema,
			approval: "write",
			async execute(_id, params) {
				await Bun.write(path.join(workdirRef, params.file), params.body);
				return { content: [{ type: "text", text: `wrote ${params.file}` }], details: {} };
			},
		};

		const { session, workdir, tempDir } = await createSessionHarness({
			tools: [writeTool as AgentTool],
			persistSession: true,
			settingsOverrides: { "rewind.fileSnapshots": true },
			responses: [
				toolCallResponse("call_w1", "write_disk", { file: "a.txt", body: "agent-edit\n" }),
				toolCallResponse("call_w2", "write_disk", { file: "created.txt", body: "new-file\n" }),
				{ content: ["UPDATED"], stopReason: "stop" },
			],
		});
		workdirRef = workdir;
		await Bun.write(path.join(workdir, "a.txt"), "original\n");

		await session.prompt("modify a.txt and create created.txt");
		await session.waitForIdle();
		const snapshotStore = await fs.readdir(path.join(tempDir.path(), "agent", "snapshots"));
		expect(snapshotStore.length).toBeGreaterThan(0);
		expect(await Bun.file(path.join(workdir, "a.txt")).text()).toBe("agent-edit\n");
		expect(await Bun.file(path.join(workdir, "created.txt")).exists()).toBe(true);

		// Simulate an external edit to a.txt after the turn finished.
		await Bun.write(path.join(workdir, "a.txt"), "external-human-edit\n");
		let conflictError: unknown;
		try {
			await session.undoLastWorkspaceTurn();
		} catch (err) {
			conflictError = err;
		}
		expect(conflictError).toBeInstanceOf(SnapshotConflictError);
		expect(await Bun.file(path.join(workdir, "a.txt")).text()).toBe("external-human-edit\n");

		// Force undo restores a.txt and removes created.txt.
		const undone = await session.undoLastWorkspaceTurn({ force: true });
		expect(undone).not.toBeNull();
		expect(undone!.result.restored).toContain("a.txt");
		expect(undone!.result.deleted).toContain("created.txt");
		expect(await Bun.file(path.join(workdir, "a.txt")).text()).toBe("original\n");
		expect(await Bun.file(path.join(workdir, "created.txt")).exists()).toBe(false);
	});

	it("scopes undoLastWorkspaceTurn to the active branch and skips checkpoints on abandoned branches", async () => {
		let workdirRef = "";
		const writeTool: AgentTool<typeof writeFileSchema, unknown> = {
			name: "write_disk",
			label: "Write Disk",
			description: "Write a file on disk",
			parameters: writeFileSchema,
			approval: "write",
			async execute(_id, params) {
				await Bun.write(path.join(workdirRef, params.file), params.body);
				return { content: [{ type: "text", text: `wrote ${params.file}` }], details: {} };
			},
		};

		const { session, workdir } = await createSessionHarness({
			tools: [writeTool as AgentTool],
			persistSession: true,
			settingsOverrides: { "rewind.fileSnapshots": true },
			responses: [
				toolCallResponse("call_b1", "write_disk", { file: "branch-a.txt", body: "from-a\n" }),
				{ content: ["DONE_A"], stopReason: "stop" },
				{ content: ["READ_ONLY_B"], stopReason: "stop" },
			],
		});
		workdirRef = workdir;

		await session.prompt("branch A turn");
		await session.waitForIdle();
		const firstEntry = session.sessionManager.getBranch()[0]!;

		// Branch back before the first user turn and run a read-only turn on the new branch.
		session.sessionManager.resetLeaf();
		await session.prompt("branch B read-only turn");
		await session.waitForIdle();
		expect(session.sessionManager.getBranch().some(entry => entry.id === firstEntry.id)).toBe(false);

		// Undo must ignore branch A's checkpoint since it is no longer on the active branch.
		expect(await session.undoLastWorkspaceTurn({ force: true })).toBeNull();
		expect(await Bun.file(path.join(workdir, "branch-a.txt")).exists()).toBe(true);
	});

	it("checkpoints queued follow-up turns independently and re-keys snapshots on moveSession", async () => {
		let workdirRef = "";
		let followUpQueued = false;
		const sessionRef: { current?: AgentSession } = {};
		const writeTool: AgentTool<typeof writeFileSchema, unknown> = {
			name: "write_disk",
			label: "Write Disk",
			description: "Write a file on disk",
			parameters: writeFileSchema,
			approval: "write",
			async execute(_id, params) {
				await Bun.write(path.join(workdirRef, params.file), params.body);
				if (!followUpQueued && sessionRef.current) {
					followUpQueued = true;
					await sessionRef.current.followUp("second queued turn");
				}
				return { content: [{ type: "text", text: `wrote ${params.file}` }], details: {} };
			},
		};

		const { session, workdir, tempDir } = await createSessionHarness({
			tools: [writeTool as AgentTool],
			persistSession: true,
			settingsOverrides: { "rewind.fileSnapshots": true },
			responses: [
				toolCallResponse("call_q1", "write_disk", { file: "first.txt", body: "turn-1\n" }),
				{ content: ["DONE_1"], stopReason: "stop" },
				toolCallResponse("call_q2", "write_disk", { file: "second.txt", body: "turn-2\n" }),
				{ content: ["DONE_2"], stopReason: "stop" },
				toolCallResponse("call_m1", "write_disk", { file: "moved.txt", body: "after-move\n" }),
				{ content: ["DONE_MOVED"], stopReason: "stop" },
			],
		});
		sessionRef.current = session;
		workdirRef = workdir;

		await session.prompt("first turn");
		await session.waitForIdle();
		expect(await Bun.file(path.join(workdir, "first.txt")).text()).toBe("turn-1\n");
		expect(await Bun.file(path.join(workdir, "second.txt")).text()).toBe("turn-2\n");

		// Undoing the latest turn removes only the queued follow-up's file, preserving turn 1.
		const undoneFollowUp = await session.undoLastWorkspaceTurn();
		expect(undoneFollowUp).not.toBeNull();
		expect(undoneFollowUp!.result.deleted).toContain("second.txt");
		expect(await Bun.file(path.join(workdir, "first.txt")).text()).toBe("turn-1\n");
		expect(await Bun.file(path.join(workdir, "second.txt")).exists()).toBe(false);

		// Moving the session re-keys workspace snapshots to the new cwd.
		const movedWorkdir = path.join(tempDir.path(), "moved-work");
		await fs.mkdir(movedWorkdir, { recursive: true });
		await session.moveSession(movedWorkdir);
		workdirRef = movedWorkdir;

		await session.prompt("edit in moved cwd");
		await session.waitForIdle();
		expect(await Bun.file(path.join(movedWorkdir, "moved.txt")).text()).toBe("after-move\n");

		const undoneMoved = await session.undoLastWorkspaceTurn();
		expect(undoneMoved).not.toBeNull();
		expect(undoneMoved!.result.deleted).toContain("moved.txt");
		expect(await Bun.file(path.join(movedWorkdir, "moved.txt")).exists()).toBe(false);
	});

	it("scopes undoLastWorkspaceTurn to files changed by the selected turn, preserving files from abandoned branches", async () => {
		let workdirRef = "";
		const writeTool: AgentTool<typeof writeFileSchema, unknown> = {
			name: "write_disk",
			label: "Write Disk",
			description: "Write a file on disk",
			parameters: writeFileSchema,
			approval: "write",
			async execute(_id, params) {
				await Bun.write(path.join(workdirRef, params.file), params.body);
				return { content: [{ type: "text", text: `wrote ${params.file}` }], details: {} };
			},
		};

		const { session, workdir } = await createSessionHarness({
			tools: [writeTool as AgentTool],
			persistSession: true,
			settingsOverrides: { "rewind.fileSnapshots": true },
			responses: [
				toolCallResponse("call_a", "write_disk", { file: "a.txt", body: "turn-a\n" }),
				{ content: ["DONE_A"], stopReason: "stop" },
				toolCallResponse("call_b", "write_disk", { file: "b.txt", body: "turn-b\n" }),
				{ content: ["DONE_B"], stopReason: "stop" },
			],
		});
		workdirRef = workdir;

		await session.prompt("create a.txt");
		await session.waitForIdle();
		const leafAfterA = session.sessionManager.getLeafId()!;

		await session.prompt("create b.txt");
		await session.waitForIdle();
		expect(await Bun.file(path.join(workdir, "a.txt")).exists()).toBe(true);
		expect(await Bun.file(path.join(workdir, "b.txt")).exists()).toBe(true);

		// Navigate conversation back to Turn A without restoring files.
		session.sessionManager.branch(leafAfterA);

		// Undoing Turn A must delete only a.txt and leave abandoned Turn B's b.txt untouched.
		const undone = await session.undoLastWorkspaceTurn();
		expect(undone).not.toBeNull();
		expect(undone!.result.deleted).toEqual(["a.txt"]);
		expect(await Bun.file(path.join(workdir, "a.txt")).exists()).toBe(false);
		expect(await Bun.file(path.join(workdir, "b.txt")).text()).toBe("turn-b\n");
	});

	it("rebinds workspace snapshots on fork() so post-fork turns persist in the forked session", async () => {
		let workdirRef = "";
		const writeTool: AgentTool<typeof writeFileSchema, unknown> = {
			name: "write_disk",
			label: "Write Disk",
			description: "Write a file on disk",
			parameters: writeFileSchema,
			approval: "write",
			async execute(_id, params) {
				await Bun.write(path.join(workdirRef, params.file), params.body);
				return { content: [{ type: "text", text: `wrote ${params.file}` }], details: {} };
			},
		};

		const { session, workdir } = await createSessionHarness({
			tools: [writeTool as AgentTool],
			persistSession: true,
			settingsOverrides: { "rewind.fileSnapshots": true },
			responses: [
				{ content: ["INITIAL"], stopReason: "stop" },
				toolCallResponse("call_fork_edit", "write_disk", { file: "forked.txt", body: "after-fork\n" }),
				{ content: ["FORK_DONE"], stopReason: "stop" },
			],
		});
		workdirRef = workdir;

		await session.prompt("initial turn");
		await session.waitForIdle();
		const parentSessionId = session.sessionManager.getSessionId();

		expect(await session.fork()).toBe(true);
		const forkSessionId = session.sessionManager.getSessionId();
		expect(forkSessionId).not.toBe(parentSessionId);
		expect(session.workspaceSnapshots.sessionId).toBe(forkSessionId);

		await session.prompt("edit after fork");
		await session.waitForIdle();
		expect(await Bun.file(path.join(workdir, "forked.txt")).text()).toBe("after-fork\n");

		// Reopening the forked session hydrates its own snapshot history and can undo the edit.
		await session.switchSession(session.sessionFile!);
		const undone = await session.undoLastWorkspaceTurn();
		expect(undone).not.toBeNull();
		expect(undone!.result.deleted).toEqual(["forked.txt"]);
		expect(await Bun.file(path.join(workdir, "forked.txt")).exists()).toBe(false);
	});

	it("defaults rewind.fileSnapshots to false and does not snapshot unless opted in", async () => {
		expect(cfgRewindFileSnapshots.default).toBe(false);
		expect(cfgRewindFileSnapshots.get(Settings.isolated())).toBe(false);

		const tempDir = TempDir.createSync("@pi-workspace-snapshots-default-");
		const workdir = path.join(tempDir.path(), "work");
		const agentDir = path.join(tempDir.path(), "agent");
		await fs.mkdir(workdir, { recursive: true });
		const authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("mock", "test-key");
		cleanups.push(() => {
			authStorage.close();
			tempDir.removeSync();
		});

		const writeTool: AgentTool<typeof writeFileSchema, unknown> = {
			name: "write_disk",
			label: "Write Disk",
			description: "Write a file on disk",
			parameters: writeFileSchema,
			approval: "write",
			async execute(_id, params) {
				await Bun.write(path.join(workdir, params.file), params.body);
				return { content: [{ type: "text", text: `wrote ${params.file}` }], details: {} };
			},
		};
		const mock = createMockModel({
			responses: [
				toolCallResponse("call_def1", "write_disk", { file: "a.txt", body: "edited\n" }),
				{ content: ["DONE"], stopReason: "stop" },
			],
		});
		const settings = await Settings.loadIsolated({
			cwd: workdir,
			agentDir,
			inMemory: true,
			overrides: { "compaction.enabled": false, "todo.enabled": false, "todo.reminders": false },
		});
		settings.setModelRole("default", `${mock.provider}/${mock.id}`);
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model: mock, systemPrompt: ["Test"], tools: [writeTool as AgentTool], messages: [] },
				convertToLlm,
				streamFn: mock.stream,
			}),
			sessionManager: SessionManager.create(workdir, path.join(tempDir.path(), "sessions")),
			settings,
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml")),
			toolRegistry: new Map([[writeTool.name, writeTool as AgentTool]]),
		});
		cleanups.push(() => {
			void session.dispose();
		});

		await session.prompt("write a.txt");
		await session.waitForIdle();
		expect(await Bun.file(path.join(workdir, "a.txt")).text()).toBe("edited\n");
		await expect(fs.readdir(path.join(agentDir, "snapshots"))).rejects.toThrow();
	});

	it("does not block function-approval read tools on pending checkpoints or capture a post-turn baseline for read-only turns", async () => {
		const readSchema = type({ file: type("string") });
		let checkpointSettled = false;
		let executedWhileCheckpointPending = false;
		const { promise: checkpointGate, resolve: releaseCheckpoint } = Promise.withResolvers<void>();

		const fnReadTool: AgentTool<typeof readSchema, unknown> = {
			name: "read_disk_fn",
			label: "Read Disk",
			description: "Read a file using function-valued read approval",
			parameters: readSchema,
			approval: () => ({ tier: "read" }),
			async execute(_id, params) {
				executedWhileCheckpointPending = !checkpointSettled;
				releaseCheckpoint();
				return { content: [{ type: "text", text: `read ${params.file}` }], details: {} };
			},
		};

		const { session, workdir } = await createSessionHarness({
			tools: [fnReadTool as AgentTool],
			persistSession: true,
			settingsOverrides: { "rewind.fileSnapshots": true },
			responses: [
				toolCallResponse("call_r1", "read_disk_fn", { file: "a.txt" }),
				{ content: ["READ_ONLY_DONE"], stopReason: "stop" },
			],
		});
		await Bun.write(path.join(workdir, "a.txt"), "hello\n");

		const originalCheckpointAsync = session.workspaceSnapshots.checkpointAsync.bind(session.workspaceSnapshots);
		let pendingCheckpoint: Promise<unknown> | undefined;
		spyOn(session.workspaceSnapshots, "checkpointAsync").mockImplementation(opts => {
			const pending = checkpointGate.then(() => originalCheckpointAsync(opts));
			pendingCheckpoint = pending;
			void pending.finally(() => {
				checkpointSettled = true;
			});
			return pending;
		});
		const originalWait = session.workspaceSnapshots.waitForPendingCheckpoint.bind(session.workspaceSnapshots);
		const waitSpy = spyOn(session.workspaceSnapshots, "waitForPendingCheckpoint").mockImplementation(async signal => {
			await checkpointGate;
			return originalWait(signal);
		});
		const baselineSpy = spyOn(session.workspaceSnapshots, "capturePostTurnBaseline");

		await session.prompt("inspect a.txt");
		await session.waitForIdle();
		await pendingCheckpoint;

		expect(executedWhileCheckpointPending).toBe(true);
		expect(waitSpy).not.toHaveBeenCalled();
		expect(checkpointSettled).toBe(true);
		expect(baselineSpy).not.toHaveBeenCalled();
		expect(await session.workspaceSnapshots.findLatestRestorableTurn()).toBeUndefined();
	});

	it("non-UI /undo previews the plan without modifying disk unless --force is passed", async () => {
		let workdirRef = "";
		const writeTool: AgentTool<typeof writeFileSchema, unknown> = {
			name: "write_disk",
			label: "Write Disk",
			description: "Write a file on disk",
			parameters: writeFileSchema,
			approval: "write",
			async execute(_id, params) {
				await Bun.write(path.join(workdirRef, params.file), params.body);
				return { content: [{ type: "text", text: `wrote ${params.file}` }], details: {} };
			},
		};

		const { session, workdir } = await createSessionHarness({
			tools: [writeTool as AgentTool],
			persistSession: true,
			settingsOverrides: { "rewind.fileSnapshots": true },
			responses: [
				toolCallResponse("call_u1", "write_disk", { file: "a.txt", body: "agent-edit\n" }),
				toolCallResponse("call_u2", "write_disk", { file: "created.txt", body: "new-file\n" }),
				{ content: ["UPDATED"], stopReason: "stop" },
			],
		});
		workdirRef = workdir;
		await Bun.write(path.join(workdir, "a.txt"), "original\n");

		await session.prompt("edit a.txt and create created.txt");
		await session.waitForIdle();
		expect(await Bun.file(path.join(workdir, "a.txt")).text()).toBe("agent-edit\n");
		expect(await Bun.file(path.join(workdir, "created.txt")).exists()).toBe(true);

		const outputs: string[] = [];
		const runtime = {
			session,
			sessionManager: session.sessionManager,
			settings: session.settings,
			cwd: workdir,
			output: (text: string) => {
				outputs.push(text);
			},
			refreshCommands: () => {},
			reloadPlugins: async () => {},
		};

		// Without --force, non-UI /undo reports the plan and leaves disk untouched.
		const previewResult = await executeAcpBuiltinSlashCommand("/undo", runtime);
		expect(previewResult).toEqual({ consumed: true });
		expect(outputs).toHaveLength(1);
		expect(outputs[0]).toContain("Undo preview (no files modified)");
		expect(outputs[0]).toContain("a.txt");
		expect(outputs[0]).toContain("created.txt");
		expect(outputs[0]).toContain("/undo --force");
		expect(await Bun.file(path.join(workdir, "a.txt")).text()).toBe("agent-edit\n");
		expect(await Bun.file(path.join(workdir, "created.txt")).exists()).toBe(true);

		// With --force, non-UI /undo applies the restore and deletes created files.
		const applyResult = await executeAcpBuiltinSlashCommand("/undo --force", runtime);
		expect(applyResult).toEqual({ consumed: true });
		expect(outputs).toHaveLength(2);
		expect(outputs[1]).toContain("Undid last turn");
		expect(await Bun.file(path.join(workdir, "a.txt")).text()).toBe("original\n");
		expect(await Bun.file(path.join(workdir, "created.txt")).exists()).toBe(false);
	});
});
