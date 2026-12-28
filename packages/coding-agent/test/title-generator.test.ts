import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { type GeneratedProvider, getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { formatModelStringWithRouting, resolveModelOverride } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { DEFAULT_TITLE_SPINNER_INTERVAL_MS } from "@oh-my-pi/pi-coding-agent/config/spinner-interval";
import { tinyTitleClient } from "@oh-my-pi/pi-coding-agent/tiny/title-client";
import titleSystemPrompt from "../src/prompts/system/title-system.md" with { type: "text" };
import {
	disposeTerminalTitleState,
	generateSessionTitle,
	initTerminalTitleState,
	setExtensionTerminalTitle,
	setSessionTerminalTitle,
	setTerminalTitlePrefix,
	setTerminalTitlePullRequest,
	setTerminalTitleSpinnerStyle,
	setTerminalTitleState,
	TERMINAL_TITLE_SPINNER_STYLES,
} from "@oh-my-pi/pi-coding-agent/utils/title-generator";
import { setNativeRenderingForTest as setNativeRendering } from "@oh-my-pi/pi-tui";
import { isWsl, logger, setTerminalHeadless } from "@oh-my-pi/pi-utils";
import { mockWindowsConsoleTitle, type WindowsConsoleTitleMock } from "./terminal-title-test-utils";

function bundled(provider: GeneratedProvider, id: string): Model<Api> {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Expected model ${provider}/${id}`);
	return model;
}

const anthropic = (id: string) => bundled("anthropic", id);
const sonnet = () => anthropic("claude-sonnet-4-5");
const ref = (model: Model<Api>) => `${model.provider}/${model.id}`;
const tinySettings = (model: Model<Api>) => Settings.isolated({ modelRoles: { tiny: ref(model) } });

function registry(models: Model<Api>[], getApiKey: () => Promise<string | undefined> = async () => "test-key") {
	return {
		getAvailable: () => models,
		getApiKey,
		getApiKeyForProvider: async () => "test-key",
		authStorage: { rotateSessionCredential: async () => false },
		resolver: () => async () => "test-key",
	} as never;
}

const textReply = (text: string) => ({ stopReason: "stop", content: [{ type: "text", text }] });
const errorReply = (errorMessage: string) => ({ stopReason: "error", errorStatus: 400, errorMessage, content: [] });

/** Spies on `completeSimple`; a string answers every call with that text. */
function mockComplete(respond: string | ((model: Model<Api>) => object)) {
	return vi
		.spyOn(ai, "completeSimple")
		.mockImplementation(async model => (typeof respond === "string" ? textReply(respond) : respond(model)) as never);
}

/** Titles `message` with `model` as the only (tiny-role) model. */
const titleWith = (model: Model<Api>, message: string) =>
	generateSessionTitle(message, registry([model]), tinySettings(model));

const attemptedIds = (spy: { mock: { calls: Array<[Model<Api>, ...unknown[]]> } }) =>
	spy.mock.calls.map(call => call[0].id);

afterEach(() => {
	vi.restoreAllMocks();
});

describe("title generator", () => {
	it("sends a single user turn without forcing a tool call and returns the marker-wrapped title", async () => {
		const complete = mockComplete("<title>Structured Title</title>");

		expect(await titleWith(sonnet(), "Investigate the resolver")).toBe("Structured Title");
		const [, request, options] = complete.mock.calls[0]!;
		expect((request as { tools?: unknown }).tools).toBeUndefined();
		expect(options).toMatchObject({ disableReasoning: true, oneOff: true });
		expect((options as { toolChoice?: unknown }).toolChoice).toBeUndefined();
		expect(request.messages.map(message => message.role)).toEqual(["user"]);
	});

	it.each([
		["uses", "Local Title"],
		["never falls back to a paid model when it fails,", null],
	])("local inference: %s the local tiny model", async (_label, localResult) => {
		const localModel = bundled("local", "lfm2.5-230m");
		const generate = vi.spyOn(tinyTitleClient, "generate").mockResolvedValue(localResult);
		const complete = mockComplete("<title>Unexpected</title>");

		const title = await generateSessionTitle(
			"Investigate the resolver",
			registry([localModel, anthropic("claude-haiku-4-5")]),
			tinySettings(localModel),
		);

		expect(title).toBe(localResult);
		expect(generate).toHaveBeenCalledWith(localModel.id, "Investigate the resolver");
		expect(complete).not.toHaveBeenCalled();
	});

	it("reports a produced local title as an unmetered request, and a null result as nothing", async () => {
		const localModel = bundled("local", "lfm2.5-230m");
		// A null result may be an abort or a failed model that never reached the worker.
		vi.spyOn(tinyTitleClient, "generate").mockResolvedValueOnce("Local Title").mockResolvedValueOnce(null);
		const reports: Array<{ message: ai.AssistantMessage; prompt: string }> = [];
		const run = () =>
			generateSessionTitle(
				"Investigate the resolver",
				registry([localModel]),
				tinySettings(localModel),
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				(message, prompt) => reports.push({ message, prompt }),
			);

		expect(await run()).toBe("Local Title");
		expect(await run()).toBeNull();
		expect(reports).toHaveLength(1);
		expect(reports[0]?.prompt).toContain("Investigate the resolver");
		expect(reports[0]?.message).toMatchObject({
			api: "local-inference",
			provider: localModel.provider,
			model: localModel.id,
			stopReason: "stop",
			content: [{ type: "text", text: "Local Title" }],
		});
		expect(reports[0]?.message.usage.totalTokens).toBe(0);
	});

	it("prefills the title marker as a trailing assistant turn for Ollama-hosted models", async () => {
		// LFM2.5's Ollama template opens a reasoning channel regardless of the disable flag; the gate comes from
		// the rule-owned host flag, not the API (Ollama serves the OpenAI Responses API).
		const model = buildModel({
			id: "lfm2.5:2.6b",
			name: "LFM2.5 2.6B",
			api: "openai-responses",
			provider: "ollama",
			baseUrl: "http://127.0.0.1:11434/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 32_768,
			maxTokens: 8_192,
		});
		const complete = mockComplete("<title>Fix login button</title>");

		expect(await titleWith(model, "the login button is broken on mobile")).toBe("Fix login button");
		const messages = complete.mock.calls[0]![1].messages;
		expect(messages.map(message => message.role)).toEqual(["user", "assistant"]);
		expect(messages.at(-1)?.content).toEqual([{ type: "text", text: "<title>" }]);
	});

	const scratchpad = "Thinking process:\n<title>Wrong internal scratchpad</title>\n";
	it.each([
		[
			"leaked <thinking>",
			"sonnet",
			`<thinking>${scratchpad}</thinking>\n<title>Fix login button</title>`,
			"Fix login button",
		],
		["leaked <think>", "sonnet", `<think>${scratchpad}</think>\n<title>Fix login button</title>`, "Fix login button"],
		[
			"leaked <reasoning>",
			"sonnet",
			`<reasoning>${scratchpad}</reasoning>\n<title>Fix login button</title>`,
			"Fix login button",
		],
		[
			"leaked ```reasoning",
			"sonnet",
			"```reasoning\n" + scratchpad + "```\n<title>Fix login button</title>",
			"Fix login button",
		],
		[
			"in-band <think> inside the title",
			"sonnet",
			"<title>Fix <think> tag parsing</title>",
			"Fix <think> tag parsing",
		],
		["JSON object", "sonnet", '{"title": "Optimize CNPG kernel reports"}', "Optimize CNPG kernel reports"],
		[
			"code-fenced JSON",
			"sonnet",
			'```json\n{"title": "Fix login button on mobile"}\n```',
			"Fix login button on mobile",
		],
		[
			"JSON inside <title>",
			"sonnet",
			'<title>{"title": "Add OAuth authentication"}</title>',
			"Add OAuth authentication",
		],
		["truncated JSON", "sonnet", '{"title": "Debug failing CI tests"', "Debug failing CI tests"],
		["none sentinel", "sonnet", "<title>none</title>", null],
		["self-closing <title/>", "sonnet", "<title/>", null],
		["bare <title>", "sonnet", "<title>", null],
		["markerless plain sentence", "deepseek", "Fix login button on mobile", "Fix login button on mobile"],
		["markerless prose preamble (Here's)", "deepseek", "Here's a thinking process:", null],
		["markerless prose preamble (Thinking)", "deepseek", "Thinking process:", null],
		["markerless prose preamble (Reasoning)", "deepseek", "Reasoning process:", null],
		["markerless title naming a <think> tag", "deepseek", "Fix <think> tag parsing", "Fix <think> tag parsing"],
		[
			"markerless title naming a ```thinking fence",
			"deepseek",
			"Fix ```thinking fence parsing",
			"Fix ```thinking fence parsing",
		],
		[
			"unclosed <title> from truncation",
			"deepseek",
			"<title>Refactor API client error handling",
			"Refactor API client error handling",
		],
	] as const)("parses a %s reply (%s)", async (_shape, family, reply, expected) => {
		const model = family === "sonnet" ? sonnet() : bundled("deepseek", "deepseek-v4-pro");
		const complete = mockComplete(reply);

		expect(await titleWith(model, "I have a quick question about the login button")).toBe(expected);
		expect(complete).toHaveBeenCalledTimes(1);
	});

	it("appends the marker instruction after a resolved TITLE_SYSTEM.md prompt", async () => {
		const model = sonnet();
		const customPrompt = "Generate lowercase colon-delimited session names.";
		const complete = mockComplete("<title>fix:resolver</title>");

		const title = await generateSessionTitle(
			"Investigate the resolver",
			registry([model]),
			tinySettings(model),
			undefined,
			undefined,
			undefined,
			customPrompt,
		);

		expect(title).toBe("fix:resolver");
		const systemPrompt = (complete.mock.calls[0]![1] as { systemPrompt?: string[] }).systemPrompt;
		expect(systemPrompt).toHaveLength(2);
		expect(systemPrompt?.[0]).toBe(customPrompt);
		expect(systemPrompt?.[1]).toContain("<title>");
	});

	it("defers titling for a greeting without invoking the model", async () => {
		const complete = mockComplete("<title>Unexpected</title>");
		expect(await titleWith(sonnet(), "hi")).toBeNull();
		expect(complete).not.toHaveBeenCalled();
	});

	it.each(["<title>none</title>", "<title/>", '<title>"None."</title>'])(
		"stops before the next paid model when the first model declines with %s",
		async reply => {
			const primary = anthropic("claude-haiku-4-5");
			const fallback = sonnet();
			const complete = mockComplete(model =>
				textReply(model.id === primary.id ? reply : "<title>Unwanted fallback title</title>"),
			);
			const settings = Settings.isolated({
				modelRoles: { tiny: ref(primary), smol: ref(fallback) },
				"retry.modelFallback": true,
				"retry.fallbackChains": { [ref(primary)]: [ref(fallback)] },
			});

			expect(
				await generateSessionTitle("I have a quick question for you", registry([primary, fallback]), settings),
			).toBeNull();
			expect(attemptedIds(complete)).toEqual([primary.id]);
		},
	);

	it.each([
		["an empty reply", []],
		["a reply cut off after an opening <title>", [{ type: "text", text: "<title>" }]],
	])("tries the next title model after %s", async (_shape, primaryContent) => {
		const primary = anthropic("claude-haiku-4-5");
		const fallback = sonnet();
		const complete = mockComplete(model =>
			model.id === primary.id
				? { stopReason: "stop", content: primaryContent }
				: textReply("<title>Fix resolver errors</title>"),
		);
		const settings = Settings.isolated({ modelRoles: { tiny: ref(primary), smol: ref(fallback) } });

		expect(await generateSessionTitle("Investigate resolver errors", registry([primary, fallback]), settings)).toBe(
			"Fix resolver errors",
		);
		expect(attemptedIds(complete)).toEqual([primary.id, fallback.id]);
	});

	/** An example title the default title prompt shows, read from the prompt so its wording can change. */
	const promptExampleTitle = (() => {
		const titles = Array.from(titleSystemPrompt.matchAll(/<title>([^<\n]+)<\/title>/g), match => match[1]);
		const example = titles.find(title => title !== "none" && !title.includes("words"));
		if (!example) throw new Error("Expected an example title in title-system.md");
		return example;
	})();

	it("tries the next title model when a reply copies a title-prompt example", async () => {
		const primary = anthropic("claude-haiku-4-5");
		const fallback = sonnet();
		const complete = mockComplete(model =>
			textReply(
				model.id === primary.id
					? `<title>${promptExampleTitle.toLowerCase()}</title>`
					: "<title>Fix resolver errors</title>",
			),
		);
		const settings = Settings.isolated({ modelRoles: { tiny: ref(primary), smol: ref(fallback) } });

		expect(await generateSessionTitle("Investigate resolver errors", registry([primary, fallback]), settings)).toBe(
			"Fix resolver errors",
		);
		expect(attemptedIds(complete)).toEqual([primary.id, fallback.id]);
	});

	it.each([
		["discards", undefined, null],
		["keeps, under a custom prompt,", "Name it in 1-3 words.", promptExampleTitle],
	])("%s a local tiny title equal to a title-prompt example", async (_label, customPrompt, expected) => {
		const localModel = bundled("local", "lfm2.5-230m");
		vi.spyOn(tinyTitleClient, "generate").mockResolvedValue(promptExampleTitle);

		expect(
			await generateSessionTitle(
				"<chat>\n<user>\nlist open PRs\n</user>\n</chat>",
				registry([localModel]),
				tinySettings(localModel),
				undefined,
				undefined,
				undefined,
				customPrompt,
			),
		).toBe(expected);
	});

	it.each([
		["missing", async () => undefined, "title-generator: no API key", { reason: "missing-api-key" }],
		[
			"throwing",
			async () => {
				throw new Error("credential lookup failed");
			},
			"title-generator: error",
			{ reason: "exception", error: "credential lookup failed" },
		],
	])("logs and returns null when title credentials are %s", async (_label, getApiKey, logMessage, fields) => {
		const model = sonnet();
		const complete = mockComplete("<title>Unexpected</title>");
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});

		expect(
			await generateSessionTitle(
				"Investigate the resolver",
				registry([model], getApiKey),
				tinySettings(model),
				"s-1",
			),
		).toBeNull();
		expect(complete).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalledWith(
			logMessage,
			expect.objectContaining({ titleSessionId: "s-1", provider: model.provider, id: model.id, ...fields }),
		);
	});

	it("stops title fallback traversal after cancellation", async () => {
		const primary = anthropic("claude-haiku-4-5");
		const fallback = sonnet();
		const controller = new AbortController();
		let apiKeyCalls = 0;
		const complete = mockComplete(() => {
			controller.abort();
			return { stopReason: "aborted", errorMessage: "Request was aborted", content: [] };
		});

		const title = await generateSessionTitle(
			"Investigate the resolver",
			registry([primary, fallback], async () => {
				apiKeyCalls += 1;
				return "test-key";
			}),
			Settings.isolated({
				modelRoles: { tiny: ref(primary), smol: ref(fallback) },
				"retry.modelFallback": true,
				"retry.fallbackChains": { [ref(primary)]: [ref(fallback)] },
			}),
			"session-abort",
			undefined,
			undefined,
			undefined,
			controller.signal,
		);

		expect(title).toBeNull();
		expect(complete).toHaveBeenCalledTimes(1);
		// The primary's own key and the fallback's, read to decide whether the
		// primary may hand a rate limit on; the fallback's own attempt never runs.
		expect(apiKeyCalls).toBe(2);
	});

	// #4355: a model catalogued `reasoning: false` that still emits thinking (Qwen3 via llama.cpp) needs the same
	// reasoning-safe budget, or the `<title>` is truncated before it is emitted.
	it.each([true, false])(
		"uses a reasoning-safe output budget when the model declares reasoning: %s",
		async reasoning => {
			const complete = mockComplete("<title>Budget Title</title>");

			expect(await titleWith({ ...sonnet(), reasoning } as Model<Api>, "Investigate the resolver")).toBe(
				"Budget Title",
			);
			expect((complete.mock.calls[0]![2] as { maxTokens?: number }).maxTokens).toBeGreaterThanOrEqual(1024);
		},
	);

	it("strips code blocks from the message sent to the model", async () => {
		const complete = mockComplete("<title>Setup Screen</title>");

		await titleWith(
			sonnet(),
			"plan a setup screen\n```\nWelcome to Claude Code v2.1.158\n```\npick provider then theme",
		);

		const userContent = String(complete.mock.calls[0]![1].messages[0]?.content ?? "");
		expect(userContent).not.toContain("Claude Code v2.1.158");
		expect(userContent).toContain("pick provider then theme");
	});

	it("resolves the model roles in precedence order: tiny -> commit -> smol", async () => {
		const tiny = anthropic("claude-haiku-4-5");
		const commit = sonnet();
		const smol = anthropic("claude-opus-4-8");
		const complete = mockComplete("<title>Test Title</title>");

		for (const [roles, expected] of [
			[{ tiny: ref(tiny), commit: ref(commit), smol: ref(smol) }, tiny],
			[{ commit: ref(commit), smol: ref(smol) }, commit],
			[{ smol: ref(smol) }, smol],
		] as const) {
			complete.mockClear();
			await generateSessionTitle(
				"Some message",
				registry([tiny, commit, smol]),
				Settings.isolated({ modelRoles: roles }),
			);
			expect(complete.mock.calls[0]?.[0]).toBe(expected);
		}
	});

	it("does not attempt the current model when no registry models are available", async () => {
		const model = sonnet();
		const complete = mockComplete("<title>Unexpected</title>");

		expect(await generateSessionTitle("Investigate", registry([]), tinySettings(model), undefined, model)).toBeNull();
		expect(complete).not.toHaveBeenCalled();
	});

	it("preserves routed current-model title fallback for distinct @upstream routes", async () => {
		const base = bundled("openrouter", "google/gemini-3.5-flash");
		const route = (upstream: string) =>
			resolveModelOverride([`openrouter/google/gemini-3.5-flash@${upstream}`], {
				getAvailable: () => [base],
			} as never).model!;
		const openaiRouted = route("openai");
		expect(formatModelStringWithRouting(route("cerebras"))).toBe("openrouter/google/gemini-3.5-flash@cerebras");
		expect(formatModelStringWithRouting(openaiRouted)).toBe("openrouter/google/gemini-3.5-flash@openai");
		const complete = mockComplete(model =>
			formatModelStringWithRouting(model).endsWith("@cerebras")
				? errorReply("upstream cerebras failed")
				: textReply("<title>Routed Recovery</title>"),
		);
		const settings = Settings.isolated({
			modelRoles: { tiny: "openrouter/google/gemini-3.5-flash@cerebras" },
			"retry.modelFallback": true,
		});

		expect(
			await generateSessionTitle("Investigate routing", registry([base]), settings, undefined, openaiRouted),
		).toBe("Routed Recovery");
		expect(complete.mock.calls.map(call => formatModelStringWithRouting(call[0]))).toEqual([
			"openrouter/google/gemini-3.5-flash@cerebras",
			"openrouter/google/gemini-3.5-flash@openai",
		]);
	});

	it("expands appended currentModel fallbackChains without merging role chains", async () => {
		const current = anthropic("claude-opus-4-8");
		const currentFallback = sonnet();
		const roleOnly = bundled("openai", "gpt-4o-mini");
		const complete = mockComplete(model =>
			model.id === current.id ? errorReply("Model unavailable") : textReply(`<title>From ${model.id}</title>`),
		);
		const settings = Settings.isolated({
			"retry.modelFallback": true,
			"retry.fallbackChains": {
				[ref(current)]: [ref(currentFallback)],
				// Role/default chains must not be merged onto the appended current model.
				tiny: [ref(roleOnly)],
				default: [ref(roleOnly)],
			},
		});

		const title = await generateSessionTitle(
			"Investigate the resolver",
			registry([current, currentFallback, roleOnly]),
			settings,
			undefined,
			current,
		);
		expect(title).toBe(`From ${currentFallback.id}`);
		expect(attemptedIds(complete)).toEqual([current.id, currentFallback.id]);
	});

	it.each([true, false])("honors modelFallback=%s when the title model returns a provider error", async enabled => {
		const smol = anthropic("claude-opus-4-8");
		const fallback = sonnet();
		const complete = mockComplete(model =>
			model.id === smol.id ? errorReply("Model unavailable") : textReply("<title>Recovered Title</title>"),
		);
		const settings = Settings.isolated({
			modelRoles: { smol: ref(smol) },
			"retry.fallbackChains": { [ref(smol)]: [ref(fallback)] },
			"retry.modelFallback": enabled,
		});

		const title = await generateSessionTitle(
			"Investigate the resolver",
			registry([smol, fallback]),
			settings,
			undefined,
			fallback,
		);
		expect(title).toBe(enabled ? "Recovered Title" : null);
		expect(attemptedIds(complete)).toEqual(enabled ? [smol.id, fallback.id] : [smol.id]);
	});
});

// The terminal title runtime is a module-global composing the emitted title from an extension override, a run-state
// separator (spinner frame, static WSL `:`, `>` or `!`) and the session label. These tests pin what reaches the sink
// (OSC `ESC]0;<title>BEL` on stdout, or the native `SetConsoleTitleW` mock on win32). `isTerminalHeadless()` defaults
// to true under `bun test` and `setTerminalTitle` needs `process.stdout.isTTY`, so both are forced open.

const OSC_TITLE_RE = /\x1b\]0;([\s\S]*?)\x07/;
const SPINNER_FRAMES = TERMINAL_TITLE_SPINNER_STYLES.centered;

// The `working` separator is a spinner frame everywhere except WSL, where the title is static `:`.
function expectWorkingSeparator(title: string | undefined, label: string): void {
	if (isWsl()) expect(title).toBe(`π : ${label}`);
	else expect(SPINNER_FRAMES.some(frame => title?.includes(frame))).toBe(true);
}

function withPlatform(platform: NodeJS.Platform, body: () => void): void {
	const original = process.platform;
	Object.defineProperty(process, "platform", { value: platform, configurable: true });
	try {
		body();
	} finally {
		Object.defineProperty(process, "platform", { value: original, configurable: true });
	}
}

describe("terminal title runtime", () => {
	let writes: string[] = [];
	let stdoutSpy: { mockRestore(): void } | undefined;
	let prevHeadless = false;
	let ttyDescriptor: PropertyDescriptor | undefined;
	let native: WindowsConsoleTitleMock;
	// Host terminal markers decide whether the title animates (WSL, VS Code) or outrank VS Code detection; hide them.
	const hostTerminalEnvKeys = [
		"TERM_PROGRAM",
		"VSCODE_PID",
		"WSL_DISTRO_NAME",
		"WSL_INTEROP",
		"KITTY_WINDOW_ID",
		"GHOSTTY_RESOURCES_DIR",
		"WEZTERM_PANE",
		"ITERM_SESSION_ID",
	] as const;
	let savedHostTerminalEnv: Record<string, string | undefined> = {};

	// Titles emitted (newest last) through either sink since the last reset.
	function emittedTitles(): string[] {
		const osc = writes.map(payload => OSC_TITLE_RE.exec(payload)?.[1]);
		return [...osc, ...native.titles].filter((t): t is string => t !== undefined);
	}

	function resetEmitted(): void {
		writes.length = 0;
		native.titles.length = 0;
	}

	function expectOnlyOverride(override: string): void {
		for (const title of emittedTitles()) expect(title).toBe(override);
		for (const payload of writes) for (const frame of SPINNER_FRAMES) expect(payload).not.toContain(frame);
	}

	beforeEach(() => {
		vi.useFakeTimers();
		savedHostTerminalEnv = Object.fromEntries(hostTerminalEnvKeys.map(key => [key, Bun.env[key]]));
		for (const key of hostTerminalEnvKeys) delete Bun.env[key];
		prevHeadless = setTerminalHeadless(false);
		ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
		Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
		native = mockWindowsConsoleTitle();
		native.succeeds = true;
		writes = [];
		stdoutSpy = spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
			writes.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk as Uint8Array));
			return true;
		});
		// Reset the module-global from the public API so tests are order-independent.
		initTerminalTitleState();
		setTerminalTitleSpinnerStyle("centered");
		setSessionTerminalTitle(undefined);
		setTerminalTitleState("idle");
		resetEmitted();
	});

	afterEach(() => {
		disposeTerminalTitleState();
		native.restore();
		stdoutSpy?.mockRestore();
		if (ttyDescriptor) Object.defineProperty(process.stdout, "isTTY", ttyDescriptor);
		else Reflect.deleteProperty(process.stdout, "isTTY");
		setTerminalHeadless(prevHeadless);
		vi.useRealTimers();
		for (const key of hostTerminalEnvKeys) {
			const value = savedHostTerminalEnv[key];
			if (value === undefined) delete Bun.env[key];
			else Bun.env[key] = value;
		}
	});

	it("keeps an extension override verbatim across run-state changes and real spinner ticks", () => {
		setExtensionTerminalTitle("Deploying prod");
		expect(emittedTitles().at(-1)).toBe("Deploying prod");
		setTerminalTitleState("working");
		vi.advanceTimersByTime(400);
		setTerminalTitleState("attention");
		setTerminalTitleState("idle");
		expectOnlyOverride("Deploying prod");
	});

	it("clears the override when an authoritative session title is set", () => {
		setExtensionTerminalTitle("Stale extension title");
		resetEmitted();
		setSessionTerminalTitle("my-session");
		const last = emittedTitles().at(-1);
		expect(last).toContain("my-session");
		expect(last).not.toContain("Stale extension title");
	});

	// An empty or blank title renders as the bare brand, so it must release ownership back to the run-state composer
	// instead of latching as a live override that strands the run state.
	it.each(["", "   "])("releases the override when an extension sets %p, keeping the run state live", title => {
		setSessionTerminalTitle("my-session");
		setExtensionTerminalTitle("Deploying prod");
		resetEmitted();

		setExtensionTerminalTitle(title);
		const released = emittedTitles().at(-1);
		expect(released).toContain("my-session");
		expect(released).not.toContain("Deploying prod");

		setTerminalTitleState("working");
		const last = emittedTitles().at(-1);
		expect(last).toContain("my-session");
		expectWorkingSeparator(last, "my-session");
	});

	it("animates the working title on Windows", () => {
		withPlatform("win32", () => {
			setTerminalTitleSpinnerStyle("line");
			setTerminalTitleSpinnerStyle("centered");
			setSessionTerminalTitle("windows-project");
			resetEmitted();

			setTerminalTitleState("working");
			expect(emittedTitles()).toEqual(["π ⠙ windows-project"]);
			resetEmitted();
			vi.advanceTimersByTime(DEFAULT_TITLE_SPINNER_INTERVAL_MS * 2);
			const titles = emittedTitles();
			expect(titles.length).toBeGreaterThan(0);
			expect(titles.every(title => SPINNER_FRAMES.some(frame => title.includes(frame)))).toBe(true);
			expect(titles.some(title => title !== "π ⠙ windows-project")).toBe(true);
		});
	});

	it("keeps the working title static under WSL", () => {
		const originalWslDistro = process.env.WSL_DISTRO_NAME;
		process.env.WSL_DISTRO_NAME = "Ubuntu";
		try {
			withPlatform("linux", () => {
				setSessionTerminalTitle("wsl-project");
				resetEmitted();
				setTerminalTitleState("working");
				expect(emittedTitles()).toEqual(["π : wsl-project"]);
				resetEmitted();
				vi.advanceTimersByTime(400);
				expect(emittedTitles()).toEqual([]);
			});
		} finally {
			if (originalWslDistro === undefined) delete process.env.WSL_DISTRO_NAME;
			else process.env.WSL_DISTRO_NAME = originalWslDistro;
		}
	});

	it("keeps the working title static in VS Code's integrated terminal", () => {
		// A ticking title makes VS Code redraw its tab list and drop close clicks.
		Bun.env.TERM_PROGRAM = "vscode";
		withPlatform("linux", () => {
			setSessionTerminalTitle("vscode-project");
			resetEmitted();
			setTerminalTitleState("working");
			expect(emittedTitles()).toEqual(["π : vscode-project"]);
			resetEmitted();
			vi.advanceTimersByTime(DEFAULT_TITLE_SPINNER_INTERVAL_MS * 4);
			expect(emittedTitles()).toEqual([]);
		});
	});

	it("reclaims the Windows console title after another process replaces it (#16842)", () => {
		// A child omp attached to the pane's console retitled it; the dedupe cache must not swallow the re-emit.
		withPlatform("win32", () => {
			setNativeRendering(true);
			try {
				setSessionTerminalTitle("HOST: Summarize self-host blog post");
				resetEmitted();
				setTerminalTitleState("working");
				expect(native.titles).toEqual([]);

				native.current = "omp";
				setTerminalTitleState("idle");
				expect(native.titles).toEqual(["HOST: Summarize self-host blog post"]);
				expect(writes).toEqual([]);
			} finally {
				setNativeRendering(false);
			}
		});
	});

	it("pins the working title static when the native path fails mid-spinner on Windows", () => {
		withPlatform("win32", () => {
			setSessionTerminalTitle("windows-project");
			setTerminalTitleState("working");
			resetEmitted();
			native.succeeds = false;
			setSessionTerminalTitle("windows-project-2");

			expect(emittedTitles().at(-1)).toBe("π : windows-project-2");
			expect(vi.getTimerCount()).toBe(0);
			resetEmitted();
			vi.advanceTimersByTime(400);
			expect(emittedTitles()).toEqual([]);
		});
	});

	it("keeps the title prefix, stripped of control characters, on the static title written after the native path fails on Windows (#20839)", () => {
		withPlatform("win32", () => {
			// BEL/ESC in the prefix would end the raw OSC title early and inject sequences.
			setTerminalTitlePrefix("\u001b🔵\u0007");
			try {
				setSessionTerminalTitle("windows-project");
				setTerminalTitleState("working");
				resetEmitted();
				native.succeeds = false;
				setSessionTerminalTitle("windows-project-2");
				expect(emittedTitles().at(-1)).toBe("🔵 π : windows-project-2");
			} finally {
				setTerminalTitlePrefix("");
			}
		});
	});

	it("titles the tab with the bare session name while a TSP terminal renders, and restores the run state after", () => {
		setSessionTerminalTitle("Ack path refactor");
		setTerminalTitleState("working");
		try {
			setNativeRendering(true);
			resetEmitted();
			// The terminal shows run state itself: no brand, no spinner ticks.
			vi.advanceTimersByTime(400);
			setTerminalTitlePullRequest(412);
			expect(emittedTitles()).toEqual(["Ack path refactor · #412"]);
			setSessionTerminalTitle("Renamed");
			expect(emittedTitles().at(-1)).toBe("Renamed · #412");
			setSessionTerminalTitle(undefined);
			setTerminalTitlePullRequest(undefined);
			expect(emittedTitles().at(-1)).toBe("omp");
			setSessionTerminalTitle("Renamed");
		} finally {
			setNativeRendering(false);
			setTerminalTitlePullRequest(undefined);
		}
		expectWorkingSeparator(emittedTitles().at(-1), "Renamed");
	});
});
