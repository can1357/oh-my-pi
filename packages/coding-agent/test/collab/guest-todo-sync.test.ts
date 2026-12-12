/**
 * Contract: a joined guest's todo list (session tracker and TODO panel) follows
 * the host's live todo updates (#22699). A real host SessionManager broadcasts
 * through CollabHost; a real CollabGuestLink backed by a real AgentSession
 * applies it.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, type Mock, spyOn } from "bun:test";
import * as os from "node:os";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Model, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { CollabGuestLink } from "@oh-my-pi/pi-coding-agent/collab/guest";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { refreshDirsFromEnv, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { defer, guestContext, hostContext, runDeferred, startHost, until } from "../helpers/tcodingagen21";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

// The guest writes its replica under getConfigRootDir(): keep it out of the real ~/.omp.
const homeDir = TempDir.createSync("pi-collab-guest-todo-home-");
const authStorage = createInMemoryAuthStorage();
let modelRegistry: ModelRegistry;
let model: Model;
let homedirSpy: Mock<typeof os.homedir>;

beforeAll(() => {
	homedirSpy = spyOn(os, "homedir").mockReturnValue(homeDir.path());
	refreshDirsFromEnv();
	installInMemoryRelay();
	authStorage.keys.setRuntime("anthropic", "test-key");
	modelRegistry = new ModelRegistry(authStorage);
	model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
});

afterEach(runDeferred);

afterAll(async () => {
	uninstallInMemoryRelay();
	authStorage.close();
	homedirSpy.mockRestore();
	refreshDirsFromEnv();
	await homeDir.remove().catch(() => {});
});

const phases = (...tasks: [string, "pending" | "completed"][]): TodoPhase[] => [
	{ name: "Tasks", tasks: tasks.map(([content, status]) => ({ content, status })) },
];

function todoResult(toolCallId: string, op: string, todoPhases: TodoPhase[]): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "todo",
		content: [{ type: "text", text: "ok" }],
		details: { op, phases: todoPhases },
		isError: false,
		timestamp: 0,
	};
}

/** Host `hostManager` and join it from a real guest session; returns that session and the panel's last list. */
async function joinedGuest(hostManager: SessionManager) {
	const host = await startHost(hostContext({ sessionManager: hostManager }));
	const dir = TempDir.createSync("pi-collab-guest-todo-");
	const manager = SessionManager.create(dir.path(), dir.path());
	const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } });
	const session = new AgentSession({ agent, sessionManager: manager, settings: Settings.isolated(), modelRegistry });
	const panel: { phases: TodoPhase[] | undefined } = { phases: undefined };
	const guest = new CollabGuestLink(
		guestContext({
			sessionManager: manager,
			session,
			setTodos: (todos: TodoPhase[]) => {
				panel.phases = todos;
			},
		}),
	);
	defer(async () => {
		await guest.leave("test cleanup").catch(() => {});
		await session.dispose().catch(() => {});
		await dir.remove().catch(() => {});
	});
	await guest.join(host.link);
	return { session, panel };
}

describe("collab host → guest todo sync (#22699)", () => {
	it("updates the guest's todo list and panel from the host's live todo results and branch moves", async () => {
		const hostManager = SessionManager.inMemory();
		hostManager.appendMessage({ role: "user", content: "plan it", timestamp: 0 });
		const { session, panel } = await joinedGuest(hostManager);
		expect(session.getTodoPhases()).toEqual([]);

		const initial = phases(["alpha", "pending"], ["beta", "pending"], ["gamma", "pending"]);
		const initId = hostManager.appendMessage(todoResult("call-1", "init", initial));
		await until(() => session.sessionManager.getEntry(initId) !== undefined, "init never replicated");
		expect(session.getTodoPhases()).toEqual(initial);
		expect(panel.phases).toEqual(initial);

		// A `view` result carries the list but changes nothing.
		const updated = phases(["alpha", "completed"], ["beta", "pending"], ["gamma", "pending"]);
		hostManager.appendMessage(todoResult("call-2", "update", updated));
		const viewId = hostManager.appendMessage(todoResult("call-3", "view", phases(["stale", "pending"])));
		await until(() => session.sessionManager.getEntry(viewId) !== undefined, "view never replicated");
		expect(session.getTodoPhases()).toEqual(updated);
		expect(panel.phases).toEqual(updated);

		// A tree move back to before the update restores that branch's list.
		const summaryId = hostManager.branchWithSummary(initId, "abandoned branch");
		await until(() => session.sessionManager.getEntry(summaryId) !== undefined, "branch never replicated");
		expect(session.getTodoPhases()).toEqual(initial);
		expect(panel.phases).toEqual(initial);
	});
});
