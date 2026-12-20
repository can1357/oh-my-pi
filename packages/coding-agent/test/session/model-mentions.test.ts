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
import { parseTypedRichText, richTextToLlmText } from "@oh-my-pi/pi-coding-agent/atoms";
import {
	convertToLlm,
	projectSkillPromptText,
	SKILL_PROMPT_MESSAGE_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { expandModelMentionTags } from "@oh-my-pi/pi-coding-agent/session/model-mention-syntax";
import {
	MODEL_MENTION_ENTRY_TYPE,
	ModelMentionRegistry,
	readModelMentions,
} from "@oh-my-pi/pi-coding-agent/session/model-mentions";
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
	model("openai", "g", "G", [Effort.Low, Effort.High]),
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

const mentionRegistry = (
	sessionManager: SessionManager,
	scopedModels = (): Model[] => [],
	roles: Record<string, string> = {},
) =>
	new ModelMentionRegistry({
		sessionManager,
		modelRegistry: registry,
		scopedModels,
		roleLookup: { getModelRole: role => roles[role] },
	});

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

const tag = (agent: string, name: string) => `<MDL id="${agent.slice(1)}" agent="${agent}" name="${name}"/>`;
const isCustom = (type: string) => (message: AgentMessage) => message.role === "custom" && message.customType === type;
const isNotice = isCustom("session-agent-notice");

function projectMentions(registry: ModelMentionRegistry, text: string): string {
	const parts = parseTypedRichText(text, { resolveModel: selector => registry.resolve(selector) });
	return richTextToLlmText(
		parts.map(part => {
			if (typeof part === "string" || part.type !== "model") return part;
			const mention = registry.register(part.selector);
			return mention
				? { type: "model", selector: mention.selector, name: mention.name, agent: mention.agent }
				: part;
		}),
	);
}

describe("model mentions", () => {
	// Inherited parent agents stay available and reserve their pseudonyms (m1), so the new mention is m2.
	test("only user prompts authorize model agents, announced once via a hidden notice", async () => {
		const { agent, agentSession } = createSession(["Synthetic done", "User done", "Continued"], {
			inheritedSessionAgents: [{ ...getBundledAgent("task")!, name: "m1", model: ["a/x"] }],
		});
		await agentSession.prompt("ask ^b/y", { synthetic: true });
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
		const turn = JSON.stringify(convertToLlm(agent.state.messages));
		expect(turn).toContain('"ask ^b/y"');
		expect(turn).toContain('"ask <MDL id=\\"2\\" agent=\\"m2\\" name=\\"Y\\"/>"');
	});

	test.each([
		{ mode: "in the same turn", queueOnly: false },
		{ mode: "when queued with an image", queueOnly: true },
	])("user-invoked skill arguments authorize model agents $mode", async ({ queueOnly }) => {
		const { agent, agentSession } = createSession(["Done"]);
		const built = await agentSession.buildUserSkillPrompt(await createTaggedSkill(), { args: "ask ^b/y to help" });
		const image = { type: "image" as const, mimeType: "image/png", data: "aGVsbG8=" };
		const content = queueOnly ? [{ type: "text" as const, text: built.message }, image] : built.message;
		await agentSession.promptCustomMessage(
			{ customType: SKILL_PROMPT_MESSAGE_TYPE, content, display: true, details: built.details, attribution: "user" },
			queueOnly ? { streamingBehavior: "steer", queueOnly } : undefined,
		);
		expect(readModelMentions(session.getBranch())).toEqual([{ agent: "m1", selector: "b/y", name: "Y" }]);
		expect(projectSkillPromptText(built.message, built.details)).toContain(`User: ask ${tag("m1", "Y")} to help`);
		expect(built.message).toContain("Skill body: ^c/w");
		const messages = queueOnly ? agent.peekSteeringQueue() : agent.state.messages;
		const skill = messages.find(isCustom(SKILL_PROMPT_MESSAGE_TYPE));
		expect(skill?.role === "custom" && skill.content).toEqual(content);
		expect(messages.some(isNotice)).toBe(true);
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

	test("registers only exact in-scope selectors, keeps punctuation outside, and reuses pseudonyms", () => {
		const scoped = mentionRegistry(SessionManager.inMemory(), () => [models[1]]);
		expect(projectMentions(scoped, "^a/x ^b/y a^b/y")).toBe(`^a/x ${tag("m1", "Y")} a^b/y`);
		expect(projectMentions(mentions, "ask ^a/x, then ^b/y. ignore ^nope/z")).toBe(
			`ask ${tag("m1", "X One")}, then ${tag("m2", "Y")}. ignore ^nope/z`,
		);
		expect(projectMentions(mentions, "^a/x")).toBe(tag("m1", "X One"));
		expect(projectMentions(mentions, "(use ^b/y) [^a/x]")).toBe(`(use ${tag("m2", "Y")}) [^a/x]`);
		expect(session.getBranch()).toHaveLength(2);
		expect(mentions.sessionAgents()[1].model).toEqual(["b/y"]);
		expect(mentions.sessionAgents()[0].systemPrompt).toBe(getBundledAgent("task")!.systemPrompt);
		const selectorOf = (agent: string) => mentions.mentions.find(mention => mention.agent === agent)?.selector;
		expect(expandModelMentionTags(`${tag("m2", "Y")} ${tag("m9", "Unknown")}`, selectorOf)).toBe(
			`^b/y ${tag("m9", "Unknown")}`,
		);
	});

	// File commands and templates split arguments on blanks and strip quotes, which used to mangle
	// tag-serialized chips; a custom command receives the raw text.
	test.each<[string, Partial<AgentSessionConfig>]>([
		[
			"custom command",
			{
				customCommands: [
					{
						path: "review.ts",
						resolvedPath: "/review.ts",
						source: "project",
						command: { name: "review", description: "Review", execute: (_args, _ctx, raw) => `Review (${raw})` },
					},
				],
			},
		],
		[
			"slash-command file",
			{ slashCommands: [{ name: "review", description: "Review", content: "Review ($ARGUMENTS)", source: "test" }] },
		],
		[
			"prompt template",
			{
				promptTemplates: [
					{
						name: "review",
						description: "Review",
						content: "Review ($ARGUMENTS)",
						source: "test",
					},
				],
			},
		],
	])("a %s expansion keeps the chosen atoms instead of re-resolving its text", async (_kind, config) => {
		// `^a/x,` re-resolved as text would pick the exact id `a/x,`; the chip names `a/x`.
		vi.spyOn(registry, "getAvailable").mockReturnValue([...models, model("a", "x,", "Comma")]);
		const { agent, agentSession } = createSession(["Done"], config);
		const paste = { type: "paste", n: 1, wrapped: true, content: "log  line\twith 'q' x" } as const;
		const richText = [
			"/review ",
			{ type: "model", selector: "a/x", name: "X One" },
			", ",
			{ type: "model", selector: "d/r:high", name: "R One · high" },
			" ",
			{ type: "model", selector: "b/y", name: "Y", agent: "m7" },
			" ",
			paste,
		] as const;
		await agentSession.prompt(richTextToLlmText(richText), { richText });
		expect(agentSession.modelMentions.map(mention => mention.selector)).toEqual(["a/x", "d/r:high", "b/y"]);
		const user = agent.state.messages.find(message => message.role === "user");
		const sentPaste =
			user?.role === "user" && user.richText?.find(part => typeof part !== "string" && part.type === "paste");
		expect(sentPaste && richTextToLlmText(sentPaste.content)).toBe(paste.content);
		const turn = JSON.stringify(convertToLlm(agent.state.messages));
		expect(turn).toContain(
			JSON.stringify(`Review (${tag("m1", "X One")}, ${tag("m2", "R One · high")} ${tag("m3", "Y")} `).slice(1, -1),
		);
	});

	test("registers a tagged effort once canonically, leaving levels a model cannot run literal; exact ids win", () => {
		vi.spyOn(registry, "getAvailable").mockReturnValue([...models, model("a", "x,", "Comma")]);
		const [high, base] = [tag("m1", "R One · high"), tag("m2", "R One")];
		expect(projectMentions(mentions, "^d/r:hi ^d/r ^d/r:auto ^d/r:high")).toBe(`${high} ${base} ${base} ${high}`);
		expect(projectMentions(mentions, "^d/r:minimal ^d/r:off ^a/x:high ^d/r:ma ^d/r:max ^a/x, ^a/x,,")).toBe(
			`^d/r:minimal ^d/r:off ^a/x:high ^d/r:ma ${tag("m3", "R Max")} ${tag("m4", "Comma")} ${tag("m4", "Comma")},`,
		);
		const [persisted] = readModelMentions(session.getBranch());
		expect(persisted).toMatchObject({ selector: "d/r:high", thinkingLevel: Effort.High });
		expect(mentions.sessionAgents().map(agent => agent.thinkingLevel)).toEqual([Effort.High, "auto", "auto", "auto"]);
	});

	test("tags speeds in either order canonically, leaving ones a model cannot realize literal, and dispatches without them", () => {
		const [fast, highFast, std] = [tag("m1", "G · fast"), tag("m2", "G · high · fast"), tag("m3", "G · std")];
		expect(
			projectMentions(
				mentions,
				"^openai/g:fast ^openai/g:high:fast ^openai/g:fa:hi ^openai/g:slow:std ^openai/g:std ^d/r:fast ^d/r:high:ultrafast",
			),
		).toBe(`${fast} ${highFast} ${highFast} ^openai/g:slow:std ${std} ^d/r:fast ^d/r:high:ultrafast`);
		expect(readModelMentions(session.getBranch()).map(mention => [mention.selector, mention.speed])).toEqual([
			["openai/g:fast", "fast"],
			["openai/g:high:fast", "fast"],
			["openai/g:std", "std"],
		]);
		expect(mentions.sessionAgents().map(agent => [agent.model, agent.thinkingLevel, agent.serviceTier])).toEqual([
			[["openai/g"], "auto", "priority"],
			[["openai/g:high"], Effort.High, "priority"],
			[["openai/g"], "auto", "none"],
		]);
	});

	// Invalid entries: bad shapes, taken numbers/selectors, non-canonical levels or speeds, modifiers not matching the selector.
	test("replays first valid entries, including tagged levels and speeds, and frees discarded branch numbers", () => {
		const append = (data: unknown) => session.appendCustomEntry(MODEL_MENTION_ENTRY_TYPE, data);
		const first = append({ agent: "m1", selector: "a/x", name: "X One" });
		for (const data of [
			null,
			{ agent: "wrong", selector: "b/y", name: "Y" },
			{ agent: "m9", selector: 3, name: "Y" },
			{ agent: "m1", selector: "c/w", name: "W" },
			{ agent: "m8", selector: "a/x", name: "X" },
			{ agent: "m7", selector: "d/r:low", name: "R One · low", thinkingLevel: "lo" },
			{ agent: "m6", selector: "d/r:max", name: "R One · max", thinkingLevel: "high" },
			{ agent: "m2", selector: "d/r:high", name: "R One · high", thinkingLevel: "high" },
			{ agent: "m5", selector: "openai/g:fast", name: "G · fast", speed: "fa" },
			{ agent: "m10", selector: "openai/g:high", name: "G · high · fast", thinkingLevel: "high", speed: "fast" },
			{ agent: "m4", selector: "openai/g:high:fast", name: "G · high · fast", thinkingLevel: "high", speed: "fast" },
		])
			append(data);
		mentions.syncFromBranch();
		expect(projectMentions(mentions, "^d/r:hi ^c/w ^openai/g:fast:high")).toBe(
			`${tag("m2", "R One · high")} ${tag("m3", "W Three")} ${tag("m4", "G · high · fast")}`,
		);
		expect(mentions.mentions.map(mention => [mention.thinkingLevel, mention.speed])).toEqual([
			[undefined, undefined],
			[Effort.High, undefined],
			[Effort.High, "fast"],
			[undefined, undefined],
		]);
		session.branch(first);
		mentions.syncFromBranch();
		expect(projectMentions(mentions, "^c/w")).toBe(tag("m2", "W Three"));
		session.resetLeaf();
		mentions.syncFromBranch();
		expect(projectMentions(mentions, "^b/y")).toBe(tag("m1", "Y"));
	});

	test("role mentions resolve the role's configured model with its configured effort; mention modifiers override per kind", () => {
		const roleRegistry = mentionRegistry(session, () => [], { swe: "d/r:xhigh" });
		// Bare role inherits the configured `:xhigh`; an explicit effort overrides it, while levels
		// the model cannot run stay literal.
		expect(projectMentions(roleRegistry, "^@swe")).toBe(tag("m1", "R One · xhigh"));
		expect(projectMentions(roleRegistry, "^@swe:high")).toBe(tag("m2", "R One · high"));
		expect(projectMentions(roleRegistry, "^@swe:minimal")).toBe("^@swe:minimal");
		// Unknown roles and role-less registries stay literal.
		expect(projectMentions(roleRegistry, "^@bogus")).toBe("^@bogus");
		expect(projectMentions(mentions, "^@swe")).toBe("^@swe");
		// The persisted agent carries the concrete selector and effort, not the role alias.
		const [persisted] = readModelMentions(session.getBranch());
		expect(persisted).toMatchObject({ selector: "d/r:xhigh", thinkingLevel: Effort.XHigh });
	});

	test("an unsupported override never switches to a later model", () => {
		const roleRegistry = mentionRegistry(session, () => [], { multi: "d/r,openai/g" });
		expect(projectMentions(roleRegistry, "^@multi")).toBe(tag("m1", "R One"));
		expect(projectMentions(roleRegistry, "^@multi:minimal")).toBe("^@multi:minimal");
	});

	test("a hop suffix stays literal when its canonical selector collides with a model id", () => {
		const roleRegistry = mentionRegistry(session, () => [], { leaf: "d/r", worker: "@leaf:max" });
		expect(projectMentions(roleRegistry, "^@worker")).toBe("^@worker");
	});

	test("a five-deep role chain resolves with the outermost effort winning", () => {
		const roleRegistry = mentionRegistry(session, () => [], {
			a: "@b:high",
			b: "@c:high",
			c: "@d:high",
			d: "@e:high",
			e: "d/r:low",
		});
		expect(projectMentions(roleRegistry, "^@a")).toBe(tag("m1", "R One · high"));
	});

	test("an override applies to the first available base without changing models", () => {
		const roleRegistry = mentionRegistry(session, () => [], { fb: "d/r:xhigh,openai/g:low" });
		expect(projectMentions(roleRegistry, "^@fb:high")).toBe(tag("m1", "R One · high"));
		expect(projectMentions(roleRegistry, "^@fb")).toBe(tag("m2", "R One · xhigh"));
	});

	test("aliases in comma lists expand in their original order", () => {
		const roleRegistry = mentionRegistry(session, () => [], { ordered: "@inner,nope/z", inner: "d/r:low" });
		expect(projectMentions(roleRegistry, "^@ordered")).toBe(tag("m1", "R One · low"));
	});

	test("`:auto` clears the role's configured effort instead of inheriting it", () => {
		const roleRegistry = mentionRegistry(session, () => [], { swe: "d/r:xhigh" });
		// `:auto` parses to an effort kind with no concrete level; it must still count as an
		// override, stripping the configured `:xhigh` back to automatic thinking.
		expect(projectMentions(roleRegistry, "^@swe:auto")).toBe(tag("m1", "R One"));
	});

	test("final-form validation: a stale configured effort never blocks a typed supported one", () => {
		const roleRegistry = mentionRegistry(session, () => [], {
			// `:minimal` is unsupported on R One, so the bare role stays literal — but typing
			// `:high` must validate the FINAL form and resolve.
			stale: "d/r:minimal",
		});
		expect(projectMentions(roleRegistry, "^@stale")).toBe("^@stale");
		expect(projectMentions(roleRegistry, "^@stale:high")).toBe(tag("m1", "R One · high"));
		// A final level the model cannot run fails the whole pattern, no matter what was typed.
		expect(projectMentions(roleRegistry, "^@stale:minimal")).toBe("^@stale:minimal");
	});

	test("literal ids ending in modifier spellings resolve to themselves through role values", () => {
		const roleRegistry = mentionRegistry(session, () => [], {
			// `d/r:max` is a literal catalog id beside base `d/r`: the role must tag the literal
			// model, never the base at a peeled `:max` effort. A modifier after it sticks to the
			// literal model too.
			lit: "d/r:max",
			litmod: "d/r:max:high",
		});
		expect(projectMentions(roleRegistry, "^@lit")).toBe(tag("m1", "R Max"));
		// R Max supports no levels in this fixture, so the modified form stays literal — crucially
		// it must NOT fall back to base `d/r` at `:high`.
		expect(projectMentions(roleRegistry, "^@litmod")).toBe("^@litmod");
	});

	test("role mentions expand chains, first-available patterns, and refuse upstream-pinned values", () => {
		const roleRegistry = mentionRegistry(session, () => [], {
			// Chain: worker points at another role; the referring role's explicit suffix wins.
			worker: "@swe:high",
			swe: "d/r:xhigh",
			// First pattern is unavailable, second resolves.
			fallback: "nope/z,d/r:low",
			// Upstream-pinned values never resolve: no scoped id matches the pinned spelling —
			// proven because `d/r` IS in the catalog, so an implementation that silently strips
			// the pin would wrongly resolve.
			pinned: "d/r@cerebras",
			// Role aliases inside comma lists expand too.
			aliased: "@swe,b/y",
		});
		expect(projectMentions(roleRegistry, "^@worker")).toBe(tag("m1", "R One · high"));
		expect(projectMentions(roleRegistry, "^@fallback")).toBe(tag("m2", "R One · low"));
		expect(projectMentions(roleRegistry, "^@pinned")).toBe("^@pinned");
		expect(projectMentions(roleRegistry, "^@aliased")).toBe(tag("m3", "R One · xhigh"));
	});

	test("role chains collapse duplicate modifiers rightmost-wins even when the expansion stacks suffixes", () => {
		const roleRegistry = mentionRegistry(session, () => [], {
			// `@swe:high` over `swe: "@base:xhigh"` over `base: "d/r:low"` expands with three stacked
			// effort suffixes (`d/r:low:xhigh:high`); the referring role's rightmost `:high` must win —
			// a round-capped collapse leaves `xhigh` or `low` standing instead.
			worker: "@swe:high",
			swe: "@base:xhigh",
			base: "d/r:low",
		});
		expect(projectMentions(roleRegistry, "^@worker")).toBe(tag("m1", "R One · high"));
	});

	test("unconfigured built-in roles without resolvable priority defaults stay literal", () => {
		const bare = mentionRegistry(session, () => [], {});
		expect(projectMentions(bare, "^@slow")).toBe("^@slow");
	});

	test("a fallback branch's hop effort never leaks into the winning leaf", () => {
		// `d/r:low` resolves first and carries no hop effort of its own; the `:high` on the
		// unused `@later` branch must not apply to it. Inverse order: the winning fallback
		// keeps its own hop effort.
		const leaking = mentionRegistry(session, () => [], { worker: "d/r:low,@later:high", later: "nope/z" });
		expect(projectMentions(leaking, "^@worker")).toBe(tag("m1", "R One · low"));
		const winning = mentionRegistry(session, () => [], { worker: "nope/z,@later:high", later: "d/r" });
		expect(projectMentions(winning, "^@worker")).toBe(tag("m1", "R One · high"));
	});

	test("hop modifiers survive unconfigured built-in fallbacks instead of binding literal ids", () => {
		// `worker` chains through the unconfigured built-in `memory` into `tiny: "@leaf:max"`.
		// Flattening the hop onto leaf text would spell `d/r:max` — a literal catalog model —
		// and silently tag the wrong model, whereas a direct `^@tiny` mention correctly stays
		// literal on the collision. The fallback-routed chain must behave identically.
		const roleRegistry = mentionRegistry(session, () => [], { worker: "@memory", tiny: "@leaf:max", leaf: "d/r" });
		expect(projectMentions(roleRegistry, "^@worker")).toBe("^@worker");
		expect(projectMentions(roleRegistry, "^@tiny")).toBe("^@tiny");
	});

	test("the `*` default shorthand and legacy `pi/` spellings resolve inside role values", () => {
		const starred = mentionRegistry(session, () => [], { worker: "*", default: "d/r:high" });
		expect(projectMentions(starred, "^@worker")).toBe(tag("m1", "R One · high"));
		const legacy = mentionRegistry(session, () => [], { worker: "pi/leaf", leaf: "d/r:low" });
		expect(projectMentions(legacy, "^@worker")).toBe(tag("m1", "R One · low"));
	});

	test("a typed effort override settles chains with unrepresentable hop levels", () => {
		// `off` hops have no mention representation, so the bare mention stays literal — but
		// typing `:high` settles the final effort by itself, and the hop never needs
		// representing. Without the precedence, the typed override would wrongly stay literal.
		const roleRegistry = mentionRegistry(session, () => [], { worker: "@leaf:off", leaf: "d/r" });
		expect(projectMentions(roleRegistry, "^@worker")).toBe("^@worker");
		expect(projectMentions(roleRegistry, "^@worker:high")).toBe(tag("m1", "R One · high"));
	});

	test("leaves bind in the configured-selector grammar before any override settles", () => {
		// `off` is a valid configured thinking level but no mention modifier: the leaf must
		// still bind its base model. Typing `:high` then settles the effort on `d/r` rather
		// than skipping to the fallback model the user ordered second; the bare mention
		// stays literal because `off` cannot be represented, never switching models either.
		const roleRegistry = mentionRegistry(session, () => [], { worker: "d/r:off,openai/g:high" });
		expect(projectMentions(roleRegistry, "^@worker")).toBe("^@worker");
		expect(projectMentions(roleRegistry, "^@worker:high")).toBe(tag("m1", "R One · high"));
	});
});
