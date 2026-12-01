import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { dispatchRpcSkillPrompt } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import {
	RpcExtensionUserMessageTracker,
	RpcPromptResults,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-prompt-results";
import { AgentSession, type AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { expandModelMentionTags } from "@oh-my-pi/pi-coding-agent/session/model-mention-syntax";
import {
	MODEL_MENTION_ENTRY_TYPE,
	ModelMentionRegistry,
	readModelMentions,
} from "@oh-my-pi/pi-coding-agent/session/model-mentions";
import { toRestoredQueuedMessage } from "@oh-my-pi/pi-coding-agent/session/queued-messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getBundledAgent } from "@oh-my-pi/pi-coding-agent/task/agents";
import { TempDir } from "@oh-my-pi/pi-utils";

const BASE = {
	api: "openai-completions",
	baseUrl: "https://example.com",
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 1024,
} satisfies Partial<ModelSpec<"openai-completions">>;
function model(provider: string, id: string, name: string, efforts?: readonly Effort[]): Model {
	const thinking = efforts ? { mode: "budget" as const, efforts } : undefined;
	return buildModel({ ...BASE, provider, id, name, reasoning: !!efforts, thinking });
}

const models = [
	model("a", "x", "X One"),
	model("b", "y", "Y"),
	model("c", "w", 'W "Three"'),
	model("d", "r", "R One", [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max]),
	model("d", "r:max", "R Max"),
];
let auth: AuthStorage;
let registry: ModelRegistry;
let session: SessionManager;
let mentions: ModelMentionRegistry;
let cleanups: Array<() => Promise<void>>;

beforeEach(async () => {
	auth = await AuthStorage.create(":memory:");
	registry = new ModelRegistry(auth, "/nonexistent/model-mentions/models.yml");
	vi.spyOn(registry, "getAvailable").mockReturnValue(models);
	vi.spyOn(registry, "getApiKey").mockResolvedValue("test-key");
	session = SessionManager.inMemory();
	cleanups = [];
	mentions = mentionRegistry(session);
});

afterEach(async () => {
	for (const cleanup of cleanups.reverse()) await cleanup();
	vi.restoreAllMocks();
	auth.close();
});

const mentionRegistry = (sessionManager: SessionManager, scopedModels = (): Model[] => []) =>
	new ModelMentionRegistry({ sessionManager, modelRegistry: registry, scopedModels });

function createSession(replies: string[] = [], config: Partial<AgentSessionConfig> = {}) {
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model: models[0], systemPrompt: ["Test"], tools: [], messages: [] },
		streamFn: createMockModel({ responses: replies.map(text => ({ content: [text] })) }).stream,
	});
	const agentSession = new AgentSession({
		agent,
		sessionManager: session,
		modelRegistry: registry,
		settings: Settings.isolated({ "compaction.enabled": false }),
		...config,
	});
	cleanups.push(() => agentSession.dispose());
	return { agent, agentSession };
}

async function createTaggedSkill() {
	const dir = TempDir.createSync("omp-model-mention-skill-");
	cleanups.push(() => dir.remove());
	const filePath = dir.join("SKILL.md");
	await Bun.write(filePath, "Skill body: ^c/w");
	return { name: "test", filePath, baseDir: dir.path(), description: "Tagged skill", source: "test" };
}

const tag = (agent: string, name: string) => `<model agent="${agent}" name="${name}"/>`;
const isCustom = (type: string) => (message: AgentMessage) => message.role === "custom" && message.customType === type;
const isNotice = isCustom("session-agent-notice");

/** Simulate an expanded user request reaching the transcript, as opposed to merely reserving its name. */
function record(text: string): string {
	const expanded = mentions.expandMentions(text);
	const message = {
		role: "user" as const,
		content: expanded.text,
		timestamp: Date.now(),
		modelMentionInput: expanded.modelMentionInput,
	};
	session.appendMessage(message);
	mentions.record(message);
	return expanded.text;
}

describe("model mentions", () => {
	// Inherited parent agents stay available and reserve their pseudonyms (m1), so the new mention is m2.
	test("only user prompts authorize model agents, announced once via a hidden notice", async () => {
		const { agent, agentSession } = createSession(["Synthetic done", "Agent done", "User done", "Continued"], {
			inheritedSessionAgents: [{ ...getBundledAgent("task")!, name: "m1", model: ["a/x"] }],
		});
		await agentSession.prompt("ask ^b/y", { synthetic: true });
		await agentSession.prompt("agent asks ^c/w", { attribution: "agent" });
		expect(agentSession.modelMentions).toEqual([]);
		await agentSession.prompt("ask ^b/y");
		expect(agentSession.modelMentions).toEqual([{ agent: "m2", selector: "b/y", name: "Y" }]);
		expect(agentSession.getSessionAgents().map(candidate => candidate.model)).toEqual([["a/x"], ["b/y"]]);
		// The description surface only absorbs tags at a base-prompt rebuild, so
		// the new pseudonym must arrive as a notice carrying its selector.
		expect(agentSession.getAdvertisedSessionAgents().map(candidate => candidate.name)).toEqual(["m1"]);
		const notice = agent.state.messages.find(isNotice);
		if (notice?.role !== "custom") throw new Error("Missing notice");
		expect(notice.display).toBe(false);
		expect(notice.content).toMatch(/`m2`[^]*b\/y/);
		// The notice is not re-emitted: the model already knows m2.
		await agentSession.prompt("continue");
		expect(agent.state.messages.filter(isNotice)).toHaveLength(1);
		// The synthetic prompt stays literal; only the user prompt is expanded.
		const turn = JSON.stringify(agent.state.messages);
		expect(turn).toContain('"ask ^b/y"');
		expect(turn).toContain('"ask <model agent=\\"m2\\" name=\\"Y\\"/>"');
	});

	test.each([
		{ mode: "in the same turn", queueOnly: false, display: true },
		{ mode: "when queued with an image", queueOnly: true, display: true },
		{ mode: "when hidden", queueOnly: false, display: false },
		{ mode: "when hidden and queued", queueOnly: true, display: false },
	])("user-invoked skill arguments authorize model agents $mode", async ({ queueOnly, display }) => {
		const { agent, agentSession } = createSession(["Done"]);
		const built = await agentSession.buildUserSkillPrompt(await createTaggedSkill(), { args: "ask ^b/y to help" });
		expect(agentSession.getSessionAgents()).toEqual([]);
		const image = { type: "image" as const, mimeType: "image/png", data: "aGVsbG8=" };
		const content = queueOnly ? [{ type: "text" as const, text: built.message }, image] : built.message;
		await agentSession.promptCustomMessage(
			{ customType: SKILL_PROMPT_MESSAGE_TYPE, content, display, details: built.details, attribution: "user" },
			queueOnly ? { streamingBehavior: "steer", queueOnly } : undefined,
		);
		if (queueOnly) expect(readModelMentions(session.getBranch())).toEqual([]);
		expect(built.message).toContain(`User: ask ${tag("m1", "Y")} to help`);
		expect(built.message).toContain("Skill body: ^c/w");
		const messages = queueOnly ? agent.peekSteeringQueue() : agent.state.messages;
		const skill = messages.find(isCustom(SKILL_PROMPT_MESSAGE_TYPE));
		expect(skill?.role === "custom" && skill.content).toEqual(content);
		expect(messages.some(isNotice)).toBe(true);
		await agentSession.waitForIdle();
		expect(readModelMentions(session.getBranch())).toEqual([{ agent: "m1", selector: "b/y", name: "Y" }]);
		expect(agentSession.modelMentions).toEqual(readModelMentions(session.getBranch()));
	});

	test("withdrawing shared and unshared queued mentions grants only the one a retained request delivers", async () => {
		const { agentSession } = createSession(["Done"]);
		await agentSession.withQueueDrainPaused(async () => {
			await agentSession.followUp("first ^a/x");
			await agentSession.followUp("keep ^a/x");
			await agentSession.followUp("remove ^b/y");
			expect(agentSession.takeQueuedMessage("first ^a/x", "followUp")?.text).toBe("first ^a/x");
			expect(agentSession.removeQueuedMessage("remove ^b/y", "followUp")).toBe(true);
			expect(agentSession.modelMentions).toEqual([]);
			expect(readModelMentions(session.getBranch())).toEqual([]);
		});
		await agentSession.waitForIdle();
		expect(agentSession.modelMentions.map(mention => mention.selector)).toEqual(["a/x"]);
		expect(agentSession.modelMentions).toEqual(readModelMentions(session.getBranch()));
	});

	test("rewinding a tagged request revokes the grant and restores its original effort spelling for retry", async () => {
		const { agentSession } = createSession(["Tagged", "Retried"]);
		const text = "ask ^d/r:hi, please";
		await agentSession.prompt(text);
		const entry = agentSession.getUserMessagesForBranching().at(-1)!;
		const { selectedText } = await agentSession.branch(entry.entryId);
		expect(selectedText).toBe(text);
		expect(agentSession.getSessionAgents()).toEqual([]);
		expect(readModelMentions(session.getBranch())).toEqual([]);
		await agentSession.prompt(selectedText);
		expect(agentSession.modelMentions.map(mention => mention.selector)).toEqual(["d/r:high"]);
	});

	test("corrects a frozen base and stale notices when a branch reuses m1", async () => {
		const { agent, agentSession } = createSession(["Low", "High", "Replayed", "Legacy", "Done"], {
			rebuildSystemPrompt: async () => ({ systemPrompt: ["Test"] }),
		});
		await agentSession.prompt("ask ^d/r:lo");
		const oldNotice = agent.state.messages.find(isNotice);
		if (oldNotice?.role !== "custom") throw new Error("Missing original announcement");
		await agentSession.refreshBaseSystemPrompt();
		await agentSession.branch(agentSession.getUserMessagesForBranching().at(-1)!.entryId);
		expect(agentSession.getAdvertisedSessionAgents().map(alias => alias.model)).toEqual([["d/r:low"]]);

		await agentSession.withQueueDrainPaused(async () => {
			await agentSession.followUp("withdraw ^d/r:hi");
			await agentSession.followUp("keep ^d/r:hi");
			expect(agent.peekFollowUpQueue().filter(isNotice)).toHaveLength(1);
			expect(agentSession.removeQueuedMessage("withdraw ^d/r:hi", "followUp")).toBe(true);
		});
		await agentSession.waitForIdle();
		const corrections = () =>
			agent.state.messages.filter(m => isNotice(m) && "content" in m && String(m.content).includes("d/r:high"));
		expect(corrections()).toHaveLength(1);
		expect(agentSession.getSessionAgents()[0]).toMatchObject({ model: ["d/r:high"], thinkingLevel: Effort.High });

		// The last notice in model context wins, even if a previous correction was accurate.
		agent.appendMessage(oldNotice);
		await agentSession.prompt("continue");
		expect(corrections()).toHaveLength(2);
		agent.appendMessage({ ...oldNotice, details: { added: ["m1"], removed: [] } });
		await agentSession.prompt("continue");
		await agentSession.prompt("continue");
		expect(corrections()).toHaveLength(3);
	});

	test("a failed session switch restores the reservations of the returned queue", async () => {
		const { agentSession } = createSession(["First", "Second"]);
		await agentSession.withQueueDrainPaused(async () => {
			await agentSession.followUp("first ^b/y");
			vi.spyOn(session, "setSessionFile").mockRejectedValueOnce(new Error("switch failed"));
			await expect(agentSession.switchSession("target.jsonl")).rejects.toThrow("switch failed");
			expect(agentSession.modelMentions).toEqual([]);
			await agentSession.followUp("second ^a/x");
		});
		await agentSession.waitForIdle();
		expect(agentSession.modelMentions).toEqual([
			{ agent: "m1", selector: "b/y", name: "Y" },
			{ agent: "m2", selector: "a/x", name: "X One" },
		]);
		expect(agentSession.modelMentions).toEqual(readModelMentions(session.getBranch()));
	});

	test("repeated queue projections validate an immutable receipt once, not its edited replacement", () => {
		const draft = `ask ^d/r:hi, ^b/y ${"long prose ".repeat(1000)}`;
		const expanded = mentions.expandMentions(draft);
		let reads = 0;
		const message = {
			role: "user" as const,
			timestamp: 1,
			content: expanded.text,
			modelMentionInput: {
				mentions: expanded.modelMentionInput!.mentions,
				get draft() {
					reads++;
					return draft;
				},
			},
		};
		for (let i = 0; i < 4; i++) expect(toRestoredQueuedMessage(message).text).toBe(draft);
		expect(reads).toBe(1);
		const edited = {
			...message,
			modelMentionInput: { ...expanded.modelMentionInput!, draft: "ask ^d/r:highly ^b/y" },
		};
		expect(toRestoredQueuedMessage(edited).text).toBe(expanded.text);
	});

	test("a canceled RPC skill never authorizes its tagged model", async () => {
		const skill = await createTaggedSkill();
		const { agentSession } = createSession([], { skills: [skill], skillsSettings: { enableSkillCommands: true } });
		const state = { isStreaming: false, hasAdmittedSubmission: false, queuedMessageCount: 0, isRunActive: false };
		const results = new RpcPromptResults(state, () => {});
		const outcome = await dispatchRpcSkillPrompt({
			ticket: results.begin("cancelled-skill"),
			results,
			session: agentSession,
			message: "/skill:test ask ^b/y to help",
			streamingBehavior: "steer",
			onError: () => {},
			extensionUserMessageTracker: new RpcExtensionUserMessageTracker(),
			isCurrent: () => false,
		});
		expect(outcome).toBe("cancelled");
		expect(readModelMentions(session.getBranch())).toEqual([]);
	});

	test("a legacy definition requires a retained user reference, not agent or skill body text", () => {
		const mention = { agent: "m1", selector: "b/y", name: "Y" };
		const body = `Delegate to ${tag("m1", "Y")}`;
		session.appendCustomEntry(MODEL_MENTION_ENTRY_TYPE, mention);
		session.appendMessage({ role: "user", attribution: "agent", content: body, timestamp: 1 });
		session.appendCustomMessageEntry(
			SKILL_PROMPT_MESSAGE_TYPE,
			body,
			true,
			{ name: "review", args: "check this" },
			"user",
		);
		expect(readModelMentions(session.getBranch())).toEqual([]);
		session.appendCustomMessageEntry(
			SKILL_PROMPT_MESSAGE_TYPE,
			body,
			true,
			{ name: "review", args: "ask ^b/y." },
			"user",
		);
		expect(readModelMentions(session.getBranch())).toEqual([mention]);
	});

	test("pre-clear definitions resolve only aliases referenced by a post-clear user", () => {
		const x = { agent: "m1", selector: "a/x", name: "X One" };
		const y = { agent: "m2", selector: "b/y", name: "Y" };
		session.appendCustomEntry(MODEL_MENTION_ENTRY_TYPE, x);
		session.appendCustomEntry(MODEL_MENTION_ENTRY_TYPE, y);
		const text = `${tag("m1", "X One")} ${tag("m2", "Y")}`;
		session.appendMessage({ role: "user", content: text, timestamp: 1 });
		session.appendResetBoundary();
		session.appendMessage({ role: "user", attribution: "agent", content: text, timestamp: 2 });
		expect(readModelMentions(session.getBranch())).toEqual([]);
		session.appendMessage({ role: "user", content: tag("m2", "Y"), timestamp: 3 });
		expect(readModelMentions(session.getBranch())).toEqual([y]);
	});

	test("registers only exact in-scope selectors, keeps punctuation outside, and reuses pseudonyms", () => {
		const scoped = mentionRegistry(SessionManager.inMemory(), () => [models[1]]);
		expect(scoped.expandMentions("^a/x ^b/y a^b/y").text).toBe(`^a/x ${tag("m1", "Y")} a^b/y`);
		expect(record("ask ^a/x, then ^b/y. ignore ^nope/z")).toBe(
			`ask ${tag("m1", "X One")}, then ${tag("m2", "Y")}. ignore ^nope/z`,
		);
		expect(record("^a/x")).toBe(tag("m1", "X One"));
		expect(mentions.sessionAgents()[1].model).toEqual(["b/y"]);
		expect(mentions.sessionAgents()[0].systemPrompt).toBe(getBundledAgent("task")!.systemPrompt);
		const selectorOf = (agent: string) => mentions.mentions.find(mention => mention.agent === agent)?.selector;
		expect(expandModelMentionTags(`${tag("m2", "Y")} ${tag("m9", "Unknown")}`, selectorOf)).toBe(
			`^b/y ${tag("m9", "Unknown")}`,
		);
	});

	test("registers a tagged effort once canonically, leaving levels a model cannot run literal; exact ids win", () => {
		vi.spyOn(registry, "getAvailable").mockReturnValue([...models, model("a", "x,", "Comma")]);
		const [high, base] = [tag("m1", "R One · high"), tag("m2", "R One")];
		expect(record("^d/r:hi ^d/r ^d/r:auto ^d/r:high")).toBe(`${high} ${base} ${base} ${high}`);
		expect(record("^d/r:minimal ^d/r:off ^a/x:high ^d/r:ma ^d/r:max ^a/x, ^a/x,,")).toBe(
			`^d/r:minimal ^d/r:off ^a/x:high ^d/r:ma ${tag("m3", "R Max")} ${tag("m4", "Comma")} ${tag("m4", "Comma")},`,
		);
		const [persisted] = readModelMentions(session.getBranch());
		expect(persisted).toMatchObject({ selector: "d/r:high", thinkingLevel: Effort.High });
		expect(mentions.sessionAgents().map(agent => agent.thinkingLevel)).toEqual([Effort.High, "auto", "auto", "auto"]);
	});

	// Invalid entries: bad shapes, taken numbers/selectors, non-canonical levels, levels not matching the selector.
	test("replays first valid entries, including tagged levels, and frees discarded branch numbers", () => {
		const append = (data: unknown) => session.appendCustomEntry(MODEL_MENTION_ENTRY_TYPE, data);
		append({ agent: "m1", selector: "a/x", name: "X One" });
		const first = session.appendMessage({ role: "user", content: tag("m1", "X One"), timestamp: 1 });
		for (const data of [
			null,
			{ agent: "wrong", selector: "b/y", name: "Y" },
			{ agent: "m9", selector: 3, name: "Y" },
			{ agent: "m1", selector: "c/w", name: "W" },
			{ agent: "m8", selector: "a/x", name: "X" },
			{ agent: "m7", selector: "d/r:low", name: "R One · low", thinkingLevel: "lo" },
			{ agent: "m6", selector: "d/r:max", name: "R One · max", thinkingLevel: "high" },
			{ agent: "m2", selector: "d/r:high", name: "R One · high", thinkingLevel: "high" },
		])
			append(data);
		session.appendMessage({ role: "user", content: tag("m2", "R One · high"), timestamp: 2 });
		mentions.syncFromBranch();
		expect(record("^d/r:hi ^c/w")).toBe(`${tag("m2", "R One · high")} ${tag("m3", "W Three")}`);
		expect(mentions.mentions.map(mention => mention.thinkingLevel)).toEqual([undefined, Effort.High, undefined]);
		session.branch(first);
		mentions.syncFromBranch();
		expect(record("^c/w")).toBe(tag("m2", "W Three"));
		session.resetLeaf();
		mentions.syncFromBranch();
		expect(record("^b/y")).toBe(tag("m1", "Y"));
	});
});
