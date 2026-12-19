// The idle drain needs an assistant tail to reproduce item 2 overtaking item 1 (#10802).
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { submitInteractiveInput } from "@oh-my-pi/pi-coding-agent/main";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { InteractiveModeContext, SubmittedUserInput } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { DroppedPrompt } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { parseQueueShorthand } from "@oh-my-pi/pi-coding-agent/modes/view-model/prompt/queue-input";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { Composer } from "../src/ui/composer/composer";

const FOLLOW_UPS = ["ITEM TWO", "ITEM THREE"];
const queue = (first = "ITEM ONE", later = FOLLOW_UPS) =>
	[first, ...later].map((item, i) => `${i + 1}. ${item}`).join("\n");
const QUEUE_LIST = `=>\n${queue()}`;
const list = (first: string, later = FOLLOW_UPS) => `=>\n${queue(first, later)}`;

function requestedPrompts(mock: MockModel): string[] {
	return mock.calls.map(call => {
		const message = call.context.messages.findLast(message => message.role === "user");
		if (!message) return "";
		if (typeof message.content === "string") return message.content;
		return message.content.map(part => (part.type === "text" ? part.text : "")).join("");
	});
}

describe("queue shorthand on an idle session with a transcript (#10802)", () => {
	let session: AgentSession | undefined;
	let authStorage: AuthStorage | undefined;
	const cleanupDirs: string[] = [];

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		authStorage?.close();
		authStorage = undefined;
		await Promise.all(cleanupDirs.splice(0).map(dir => removeWithRetries(dir)));
		vi.restoreAllMocks();
	});

	async function setup(skillCommands = new Map<string, Skill>(), extensionFactory?: ExtensionFactory) {
		const mock = createMockModel({ handler: { content: ["ok"] } });
		const model = { ...mock, input: ["text", "image"] as ("text" | "image")[] };
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			streamFn: mock.stream,
			convertToLlm,
		});
		authStorage = await AuthStorage.create(":memory:");
		const modelRegistry = new ModelRegistry(authStorage, undefined, { cacheDbPath: ":memory:" });
		let apiKey = async (): Promise<string | undefined> => "test-key";
		vi.spyOn(modelRegistry, "getApiKey").mockImplementation(() => apiKey());
		const sessionManager = SessionManager.inMemory();
		let extensionRunner: ExtensionRunner | undefined;
		if (extensionFactory) {
			const runtime = new ExtensionRuntime();
			const extension = await loadExtensionFromFactory(
				extensionFactory,
				process.cwd(),
				new EventBus(),
				runtime,
				"queue-test",
			);
			extensionRunner = new ExtensionRunner([extension], runtime, process.cwd(), sessionManager, modelRegistry);
		}
		const live = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
			modelRegistry,
			extensionRunner,
		});
		session = live;
		live.setFollowUpMode("one-at-a-time", false);
		// The transcript must end in an assistant turn: that is the tail the idle drain resumes from.
		await live.prompt("earlier turn");
		await live.waitForIdle();
		mock.reset();

		const dropped: DroppedPrompt[] = [];
		live.setPromptDropped(prompt => dropped.push(prompt));

		const editor = new Composer();
		const showError = vi.fn();
		const mode = {
			markPendingSubmissionStarted: (input: SubmittedUserInput) => {
				input.started = true;
				return true;
			},
			finishPendingSubmission: () => {},
			showError,
			checkShutdownRequested: async () => {},
			skillCommands,
			optimisticSkillMessagePending: false,
			renderOptimisticSkillMessage: () => {},
			clearOptimisticSkillMessage: () => {},
			restoreDroppedPrompt: (prompt: DroppedPrompt) => dropped.push(prompt),
		};
		let pending: SubmittedUserInput | undefined;
		const ctx = {
			composer: editor,
			session: live,
			sessionManager: live.sessionManager,
			collabGuest: undefined,
			yieldCompaction: undefined,
			compactionQueuedMessages: [],
			showStatus: vi.fn(),
			showWarning: vi.fn(),
			showError,
			updatePendingMessagesDisplay: () => {},
			recordLocalSubmission: () => () => {},
			withLocalSubmission: async <T>(_text: string, fn: () => Promise<T>) => fn(),
			startPendingSubmission: (input: Omit<SubmittedUserInput, "cancelled" | "started">) => ({
				...input,
				cancelled: false,
				started: false,
			}),
			// The interactive run loop: it dispatches a submission through submitInteractiveInput
			// only after the input handler that handed it over has returned.
			onInputCallback: (submission: SubmittedUserInput) => {
				pending = submission;
			},
		} as unknown as InteractiveModeContext;
		const controller = new InputController(ctx);
		const submitList = async (list = QUEUE_LIST, duringDispatch?: () => Promise<void>) => {
			editor.setText(list);
			const body = parseQueueShorthand(list);
			if (body === undefined) throw new Error("Expected queue shorthand");
			await controller.handleQueueCommand(body);
			if (!pending) throw new Error("Expected the first item to be handed to the run loop");
			const dispatched = submitInteractiveInput(mode, live, pending);
			await duringDispatch?.();
			await dispatched;
			await live.waitForIdle();
		};
		/** Answer the first item's API-key lookup with `key()`; the seed turn already ran. */
		const setApiKey = (key: () => Promise<string | undefined>) => {
			apiKey = key;
		};
		return { session: live, mock, dropped, showError, submitList, setApiKey };
	}

	async function writeSkill(name: string): Promise<Skill> {
		const skillDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-queue-skill-"));
		cleanupDirs.push(skillDir);
		const filePath = path.join(skillDir, `${name}.md`);
		await Bun.write(filePath, `---\nname: ${name}\n---\nSummarize recent changes.\n`);
		return { name, description: "", filePath, baseDir: skillDir, source: "test" };
	}

	/** Hold the first item's turn setup after admission (the rest is queued) until `release`. */
	function holdSetup(setApiKey: (key: () => Promise<string | undefined>) => void) {
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		setApiKey(async () => {
			reached.resolve();
			await release.promise;
			return "test-key";
		});
		return { reached: reached.promise, release: () => release.resolve() };
	}

	it.each([false, true])("dispatches the first item before follow-ups (skill=%s)", async hasSkill => {
		const skills = hasSkill ? new Map([["skill:recap", await writeSkill("recap")]]) : undefined;
		const { mock, dropped, submitList } = await setup(skills);
		await submitList(hasSkill ? list("/skill:recap now") : QUEUE_LIST);
		expect(requestedPrompts(mock)).toEqual([
			hasSkill ? expect.stringContaining("Summarize recent changes.") : "ITEM ONE",
			...FOLLOW_UPS,
		]);
		expect(dropped).toEqual([]);
	});

	it.each([false, true])("hands back the whole list when first-item setup fails (skill=%s)", async hasSkill => {
		const skill = hasSkill ? await writeSkill("gone") : undefined;
		const { session, mock, dropped, showError, submitList, setApiKey } = await setup(
			skill && new Map([["skill:gone", skill]]),
		);
		if (skill) await fs.rm(skill.filePath);
		else setApiKey(async () => undefined);
		const first = skill ? "/skill:gone now" : "ITEM ONE";
		await submitList(list(first));
		expect(requestedPrompts(mock)).toEqual([]);
		expect(session.getQueuedMessages().followUp).toEqual([]);
		expect(dropped).toEqual([{ text: first, followUps: FOLLOW_UPS }]);
		if (!skill) expect(showError).toHaveBeenCalledWith(expect.stringContaining("No API key found"));
	});

	it.each([false, true])("an abort during first-item setup restores the list (Esc=%s)", async escape => {
		const { session, mock, dropped, submitList, setApiKey } = await setup();
		const held = holdSetup(setApiKey);
		let restored: string[] | undefined;
		await submitList(QUEUE_LIST, async () => {
			await held.reached;
			if (escape) {
				restored = session.clearQueue({ forInterrupt: true }).followUp.map(message => message.text);
				void session.abort({ reason: USER_INTERRUPT_LABEL });
			} else {
				// Let the stranded-queue drain run while turn setup is still parked.
				await session.abort();
			}
			held.release();
		});
		if (escape) expect(restored).toEqual([]);
		expect(requestedPrompts(mock)).toEqual([]);
		expect(session.getQueuedMessages().followUp).toEqual([]);
		expect(dropped).toEqual([{ text: "ITEM ONE", followUps: FOLLOW_UPS }]);
	});

	it("keeps the follow-ups from a run that starts while the first item is in setup", async () => {
		const { session, mock, submitList, setApiKey } = await setup();
		const setup1 = holdSetup(setApiKey);

		await submitList(QUEUE_LIST, async () => {
			await setup1.reached;
			// An autonomous run (an IRC wake) claims the agent before the first item goes live.
			await session.agent.prompt({
				role: "user",
				content: [{ type: "text", text: "AUTONOMOUS" }],
				attribution: "agent",
				timestamp: Date.now(),
			});
			setup1.release();
		});

		expect(requestedPrompts(mock)).toEqual(["AUTONOMOUS", "ITEM ONE", "ITEM TWO", "ITEM THREE"]);
	});

	it.each([false, true])(
		"dispatches follow-ups only after the extension command succeeds (throws=%s)",
		async throws => {
			let queuedDuringCommand: readonly string[] | undefined;
			const { mock, dropped, submitList } = await setup(undefined, pi => {
				pi.registerCommand("note", {
					handler: async () => {
						queuedDuringCommand = session?.getQueuedMessages().followUp;
						if (throws) throw new Error("note failed");
					},
				});
			});
			await submitList(list("/note hi"));
			expect(queuedDuringCommand).toEqual([]);
			expect(requestedPrompts(mock)).toEqual(throws ? [] : FOLLOW_UPS);
			expect(dropped).toEqual(throws ? [{ text: "/note hi", followUps: FOLLOW_UPS }] : []);
		},
	);

	it("refuses a list with a later extension command before sending any of it", async () => {
		const { mock, dropped, showError, submitList } = await setup(undefined, pi => {
			pi.registerCommand("note", { handler: async () => {} });
		});

		await submitList("=>\n1. ITEM ONE\n2. /note hi\n3. ITEM THREE");

		expect(requestedPrompts(mock)).toEqual([]);
		expect(dropped).toEqual([{ text: "ITEM ONE", followUps: ["/note hi", "ITEM THREE"] }]);
		expect(showError).toHaveBeenCalledWith(expect.stringContaining('"/note"'));
	});
});
