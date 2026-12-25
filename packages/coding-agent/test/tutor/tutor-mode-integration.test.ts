import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createTools, type Tool, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { deleteCourse, listCourses, loadCourse, saveCourse } from "@oh-my-pi/pi-coding-agent/tutor/store";
import { TutorTool } from "@oh-my-pi/pi-coding-agent/tutor/tools/tutor-tool";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "../../src/ui/theme/service";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { createModeTerminal } from "../helpers/mode-terminal";
import { getTestModel } from "../helpers/model-fixtures";

const topic = "Rust lifetimes";
const skill = "Lifetime elision";

describe("InteractiveMode tutor mode integration", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let temp: TempDir;
	let session: AgentSession;
	let mode: InteractiveMode;
	let replies: AssistantMessage[];

	beforeAll(() => {
		initTheme();
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});
	afterAll(() => authStorage.close());

	beforeEach(async () => {
		resetSettingsForTest();
		temp = TempDir.createSync("pi-tutor-mode-");
		const cwd = temp.path();
		const settings = await Settings.init({
			cwd,
			agentDir: cwd,
			inMemory: true,
			overrides: { "compaction.enabled": false, "plan.enabled": true },
		});
		const toolSession: ToolSession = {
			cwd,
			settings,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
		};
		const tools = await createTools(toolSession, ["read"]);
		const toolRegistry = new Map<string, Tool>(tools.map(tool => [tool.name, tool]));
		toolRegistry.set(
			"tutor",
			new TutorTool({
				...toolSession,
				getTutorCourse: () => session.getTutorCourse(),
				setTutorCourse: course => session.setTutorCourse(course, { known: true }),
			}) as unknown as Tool,
		);
		const model = getTestModel("anthropic", candidate => candidate.id === "claude-sonnet-4-5");
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools, messages: [] } }),
			sessionManager: SessionManager.create(cwd, cwd),
			settings,
			modelRegistry,
			toolRegistry,
			rebuildSystemPrompt: async () => ({ systemPrompt: ["Test"] }),
		});
		replies = [];
		session.agent.streamFn = () => {
			const message = replies.shift() ?? createAssistantMessage("Continue.");
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				stream.push({ type: "start", partial: message });
				stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message });
			});
			return stream;
		};
		mode = new InteractiveMode(
			session,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			createModeTerminal().frame,
		);
	});
	afterEach(async () => {
		mode.stop();
		await session.dispose();
		vi.restoreAllMocks();
		temp.removeSync();
		resetSettingsForTest();
	});

	function activeCourse() {
		const course = session.getTutorCourse();
		if (!course) throw new Error("Expected an active course");
		return course;
	}
	function contexts() {
		return session.agent.state.messages.flatMap(message =>
			message.role === "custom" && message.customType === "tutor-mode-context" ? [message.content] : [],
		);
	}

	it("starts the named lesson with one saved course and the tutor tool enabled", async () => {
		expect(await mode.handleTutorCommand(topic)).toContain(topic);
		const course = activeCourse();
		expect(await listCourses(temp.path())).toEqual([expect.objectContaining({ id: course.id, topic })]);
		expect(session.getEnabledToolNames()).toContain("tutor");
		expect(session.sessionManager.buildSessionContext()).toMatchObject({
			mode: "tutor",
			modeData: { courseId: course.id },
		});
	});

	it("sends course context once until an external edit changes the lesson", async () => {
		await mode.handleTutorCommand(topic);
		await session.prompt("Begin");
		const first = contexts();
		expect(first).toHaveLength(1);
		expect(first[0]).toContain(topic);
		await session.prompt("Continue");
		expect(contexts()).toEqual(first);
		await saveCourse({ ...activeCourse(), subskills: [{ name: skill, level: 3 }] }, temp.path());
		await session.prompt("Review");
		expect(contexts()).toEqual([...first, expect.stringContaining(`${skill}: 3/5`)]);
	});

	it("records the model's outline and level without resending context it already knows", async () => {
		await mode.handleTutorCommand(topic);
		for (const args of [
			{ op: "outline", subskills: [{ name: skill }] },
			{ op: "level", subskill: skill, level: 2 },
		]) {
			replies.push({
				...createAssistantMessage(""),
				stopReason: "toolUse",
				content: [{ type: "toolCall", id: args.op, name: "tutor", arguments: args }],
			});
		}
		await session.prompt("Record placement");
		const course = activeCourse();
		expect(course.subskills).toEqual([{ name: skill, level: 2 }]);
		expect(await loadCourse(course.id, temp.path())).toEqual(course);
		const first = contexts();
		expect(first).toHaveLength(1);
		await session.prompt("Next question");
		expect(contexts()).toEqual(first);
	});

	it("leaves no active course, tutor tool or hidden instructions after /tutor off", async () => {
		await mode.handleTutorCommand(topic);
		await session.prompt("Begin");
		expect(contexts()).toHaveLength(1);
		await mode.handleTutorCommand("off");
		expect(session.getEnabledToolNames()).not.toContain("tutor");
		expect(session.getTutorCourse()).toBeUndefined();
		expect(session.sessionManager.buildSessionContext().mode).toBe("none");
		expect(contexts()).toEqual([]);
	});

	it("refuses tutor entry during planning without creating a course", async () => {
		await mode.handlePlanModeCommand("Plan a release");
		const warning = vi.spyOn(mode, "showWarning");
		expect(await mode.handleTutorCommand(topic)).toBeUndefined();
		expect(warning).toHaveBeenCalledWith(expect.stringContaining("plan mode"));
		expect(await listCourses(temp.path())).toEqual([]);
		expect(session.sessionManager.buildSessionContext().mode).toBe("plan");
	});

	it("refuses goal entry during a lesson", async () => {
		await mode.handleTutorCommand(topic);
		const warning = vi.spyOn(mode, "showWarning");
		await mode.handleGoalModeCommand("Ship the release");
		expect(warning).toHaveBeenCalledWith(expect.stringContaining("tutor mode"));
		expect(session.getGoalModeState()).toBeUndefined();
		expect(session.sessionManager.buildSessionContext().mode).toBe("tutor");
	});

	it.each([false, true])("reconciles the journal on init (course deleted: %s)", async deleted => {
		await mode.handleTutorCommand(topic);
		const course = activeCourse();
		// Resume with only the journal and files, not the previous lesson's transient state.
		mode.stop();
		session.setTutorCourse(undefined);
		await session.setActiveToolsByName(["read"]);
		if (deleted) await deleteCourse(course.id, temp.path());
		mode = new InteractiveMode(
			session,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			createModeTerminal().frame,
		);
		vi.spyOn(vcs, "repo").mockReturnValue(null);
		vi.spyOn(vcs, "git").mockReturnValue(null);
		await mode.init({ suppressWelcomeIntro: true });
		if (deleted) {
			expect(session.getTutorCourse()).toBeUndefined();
			expect(session.getEnabledToolNames()).not.toContain("tutor");
			expect(session.sessionManager.buildSessionContext().mode).toBe("none");
		} else {
			expect(session.getTutorCourse()).toEqual(course);
			expect(session.getEnabledToolNames()).toContain("tutor");
		}
	});
});
