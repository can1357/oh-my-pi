import { afterAll, afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import { agentLoop, type AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { AgentLoopConfig } from "@oh-my-pi/pi-agent-core/types";
import * as ai from "@oh-my-pi/pi-ai";
import type { Api, AssistantMessage, Message, Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type {
	AskRequestedEvent,
	AskResolvedEvent,
	ExtensionAskAnswer,
	ExtensionAskData,
	ExtensionFormDialogResult,
	ExtensionUIDialogOptions,
	ExtensionUISelectItem,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { PendingInteractions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/pending-interactions";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { AskTool, recoverAskHtml } from "@oh-my-pi/pi-coding-agent/tools/ask";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import * as terminalSession from "@oh-my-pi/pi-tui/driver/session";
import { tagImageAttachmentSource } from "@oh-my-pi/pi-coding-agent/utils/image-source";
import { ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

// 1x1 transparent PNG.
const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

const DB_FORM = `<form>
  <p>Sessions live in memory.</p>
  <fieldset>
    <legend>Session store</legend>
    <label><input type="radio" name="store" value="sqlite" checked> SQLite</label>
    <label><input type="radio" name="store" value="redis"> Redis</label>
  </fieldset>
  <label>Lifetime (days) <input type="number" name="ttl" value="30"></label>
</form>`;

function createSession(overrides: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd: "/tmp/test",
		hasUI: true,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "ask.notify": "off" }),
		...overrides,
		canPromptUser: overrides.canPromptUser ?? overrides.hasUI ?? true,
	};
}

type Select = (
	title: string,
	options: ExtensionUISelectItem[],
	dialogOptions?: ExtensionUIDialogOptions,
) => Promise<string | undefined>;
type Input = (
	title: string,
	placeholder?: string,
	dialogOptions?: ExtensionUIDialogOptions,
) => Promise<string | undefined>;
type Editor = (
	title: string,
	prefill?: string,
	dialogOptions?: ExtensionUIDialogOptions,
	editorOptions?: { promptStyle?: boolean },
) => Promise<string | undefined>;
type FormDialog = (
	html: string,
	dialogOptions?: ExtensionUIDialogOptions,
) => Promise<ExtensionFormDialogResult | undefined>;

interface PromptUi {
	formDialog?: FormDialog;
	select?: Select;
	input?: Input;
	editor?: Editor;
	abort?: () => void;
	steeringSignal?: AbortSignal;
}

function createContext(args: PromptUi): AgentToolContext {
	const unexpected = async () => {
		throw new Error("unexpected prompt");
	};
	// AgentToolContext includes many runtime fields; tests only need UI + abort behavior.
	return {
		hasUI: true,
		ui: {
			...(args.formDialog ? { formDialog: args.formDialog } : {}),
			select: args.select ?? unexpected,
			input: args.input ?? unexpected,
			editor: args.editor ?? unexpected,
		},
		abort: args.abort ?? (() => {}),
		...(args.steeringSignal ? { toolCall: { steeringSignal: args.steeringSignal } } : {}),
	} as unknown as AgentToolContext;
}

function ask(ui: PromptUi, html = DB_FORM, overrides: Partial<ToolSession> = {}) {
	return new AskTool(createSession(overrides)).execute("ask", { html }, undefined, undefined, createContext(ui));
}

function label(option: ExtensionUISelectItem | undefined): string | undefined {
	return typeof option === "string" ? option : option?.label;
}

function text(result: { content: { type: string; text?: string }[] }): string | undefined {
	const block = result.content[0];
	return block?.type === "text" ? block.text : undefined;
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("AskTool form dialog", () => {
	it("returns JSON and field labels, keeping normalized option notes separate", async () => {
		const data = { store: "redis", ttl: 7 };
		const note = {
			name: "store",
			question: "Session store",
			option: "Redis",
			value: "redis",
			text: "  shared\ncache ",
		};
		const result = await ask({ formDialog: async () => ({ data, notes: [note] }) });
		expect(text(result)).toBe(
			`User answers:\n${JSON.stringify(data, null, 2)}\nOption notes:\n- Session store: Redis [store="redis"] — shared cache`,
		);
		expect(result.details).toEqual({
			answers: [
				{ name: "store", question: "Session store", answer: "Redis" },
				{ name: "ttl", question: "Lifetime (days)", answer: "7" },
			],
			notes: [note],
		});
	});

	it("passes the configured timeout, except in plan mode", async () => {
		const timeouts: (number | undefined)[] = [];
		const formDialog: FormDialog = async (_html, options) => {
			timeouts.push(options?.timeout);
			return { data: { store: "sqlite" } };
		};
		const settings = Settings.isolated({ "ask.timeout": 30, "ask.notify": "off" });
		await ask({ formDialog });
		await ask({ formDialog }, DB_FORM, { settings });
		await ask({ formDialog }, DB_FORM, {
			settings,
			getPlanModeState: () => ({ enabled: true, planFilePath: "/tmp/plan.md" }),
		});

		expect(timeouts).toEqual([undefined, 30_000, undefined]);
	});

	it("reports a timed-out submission as the form's current values", async () => {
		const notes = [
			{ name: "store", question: "Session store", option: "SQLite", value: "sqlite", text: "no service needed" },
		];
		const result = await ask({
			formDialog: async () => ({ data: { store: "sqlite", ttl: 30 }, notes, timedOut: true }),
		});

		expect(text(result)).toBe(
			`No answer before the timeout; submitted the form's current values:\n${JSON.stringify({ store: "sqlite", ttl: 30 }, null, 2)}\nOption notes:\n- Session store: SQLite [store="sqlite"] — no service needed`,
		);
		expect(result.details?.timedOut).toBe(true);
		expect(result.details?.notes).toEqual(notes);
	});

	it("gives no answer when a timeout leaves a required field empty", async () => {
		const result = await ask(
			{ formDialog: async () => ({ data: { transport: "" }, timedOut: true }) },
			'<form><input name="transport" required></form>',
		);
		expect(text(result)).toContain("no answer was given");
		expect(result.details).toEqual({ answers: [], timedOut: true });
	});

	it("aborts the turn when the user cancels the form", async () => {
		const abort = vi.fn();
		const outcome = ask({ formDialog: async () => undefined, abort });

		await expect(outcome).rejects.toThrow(new ToolAbortError("Ask tool was cancelled by the user"));
		expect(abort).toHaveBeenCalledTimes(1);
	});

	it("surfaces a failed form dialog as a tool error without aborting the turn", async () => {
		const abort = vi.fn();
		const outcome = ask({
			formDialog: async () => {
				throw new Error("ACP client failed the formDialog elicitation: Unsupported ACP elicitation form");
			},
			abort,
		});

		const error = await outcome.then(
			() => undefined,
			(rejection: unknown) => rejection,
		);
		expect(error).not.toBeInstanceOf(ToolAbortError);
		expect((error as Error).message).toContain("Unsupported ACP elicitation form");
		expect(abort).not.toHaveBeenCalled();
	});

	it("tells the model a form without named controls needs one, without showing it", async () => {
		const formDialog = vi.fn<FormDialog>();
		const result = await ask(
			{ formDialog },
			"<form><p>Pick one</p><label><input type='radio' value='a'> A</label></form>",
		);

		expect(text(result)).toContain("no named controls");
		expect(result.details).toEqual({ answers: [] });
		expect(formDialog).not.toHaveBeenCalled();
	});

	const radio = (name: string, value: string) =>
		`<label><input type="radio" name="${name}" value="${value}"> ${value}</label>`;
	const group = (...radios: string[]) => `<fieldset><legend>Sharing</legend>${radios.join("")}</fieldset>`;
	const common = radio("shared_sources", "common");
	const personal = radio("personal_auto", "personal");
	it.each([
		{ shape: "different radio names in one fieldset", body: group(common, personal), valid: false },
		{ shape: "shared radio name", body: group(common, radio("shared_sources", "personal")), valid: true },
		{ shape: "lone radio", body: group(common), valid: true },
		{ shape: "different fieldsets", body: group(common) + group(personal), valid: true },
	])("validates $shape before showing the form", async ({ body, valid }) => {
		const formDialog = vi.fn<FormDialog>(async () => ({ data: { shared_sources: "common" } }));
		const result = await ask({ formDialog }, `<form>${body}</form>`);
		expect(formDialog).toHaveBeenCalledTimes(valid ? 1 : 0);
		if (valid) {
			expect(result.details?.answers[0]).toMatchObject({ name: "shared_sources", answer: "common" });
		} else {
			expect(result.details).toEqual({ answers: [] });
			for (const label of ["shared_sources", "personal_auto", "Sharing"]) expect(text(result)).toContain(label);
		}
	});

	it("closes for a message the user queued without cancelling the turn, but stays open for other interrupts", async () => {
		const interrupt = (source: string) => {
			const steering = new AbortController();
			const abort = vi.fn();
			const formDialog: FormDialog = async (_html, options) => {
				steering.abort(source);
				return options?.signal?.aborted ? undefined : { data: { store: "sqlite" } };
			};
			const outcome = ask({ formDialog, abort, steeringSignal: steering.signal });
			return { outcome, abort };
		};

		const user = interrupt("user");
		await expect(user.outcome).rejects.toThrow("Ask interrupted by message");
		expect(user.abort).not.toHaveBeenCalled();

		const irc = interrupt("irc");
		expect((await irc.outcome).details?.answers[0]).toMatchObject({ name: "store", answer: "SQLite" });
	});

	it("tells the model what the user answered before a message closed the form", async () => {
		const steering = new AbortController();
		const formDialog: FormDialog = async (_html, options) => {
			options?.onAbandon?.({
				data: { store: "postgres" },
				notes: [{ name: "store", question: "Store", option: "Postgres", value: "postgres", text: "managed  one" }],
			});
			steering.abort("user");
			return undefined;
		};
		const outcome = ask({ formDialog, steeringSignal: steering.signal });

		const error = await outcome.then(
			() => undefined,
			(rejection: unknown) => rejection,
		);
		expect(error).toBeInstanceOf(ToolAbortError);
		const message = (error as Error).message;
		expect(message).toContain("Ask interrupted by message");
		expect(message).toContain('"store": "postgres"');
		expect(message).toContain("Store: Postgres");
		expect(message).toContain("managed one");
	});

	it("delivers queued steering while the form is open without cancelling the turn", async () => {
		const abort = vi.fn();
		const wake = Promise.withResolvers<void>();
		let queued = false;
		let closed = false;
		const formDialog: FormDialog = async (_html, options) => {
			queued = true;
			wake.resolve();
			const { promise, resolve } = Promise.withResolvers<undefined>();
			options?.signal?.addEventListener(
				"abort",
				() => {
					closed = true;
					resolve(undefined);
				},
				{ once: true },
			);
			return promise;
		};
		const context = createContext({ formDialog, abort });
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "ask-1", name: "ask", arguments: { html: DB_FORM } }] },
				{ content: ["I will revisit the store after handling the new request."] },
			],
		});
		const config: AgentLoopConfig = {
			model: mock.model,
			convertToLlm: messages => messages as Message[],
			getToolContext: toolCall => ({ ...context, toolCall }) as AgentToolContext,
			hasSteeringMessages: () => queued,
			waitForSteeringMessages: () => wake.promise,
			getSteeringMessages: async () => {
				if (!queued) return [];
				queued = false;
				return [{ role: "user", content: "Check the schema first", timestamp: Date.now() }];
			},
		};
		const controller = new AbortController();
		// Safety only: the real steering watcher must release the dialog before this fires.
		const timer = setTimeout(() => controller.abort("ask stayed open"), 2000);
		try {
			const events = [];
			for await (const event of agentLoop(
				[{ role: "user", content: "Choose a store", timestamp: Date.now() }],
				{ systemPrompt: ["Test"], messages: [], tools: [new AskTool(createSession())] },
				config,
				controller.signal,
				mock.stream,
			)) {
				events.push(event);
			}
			expect(controller.signal.aborted).toBe(false);
			expect(closed).toBe(true);
			expect(abort).not.toHaveBeenCalled();
			const result = events.find(event => event.type === "tool_execution_end" && event.toolName === "ask");
			if (result?.type !== "tool_execution_end") throw new Error("ask did not finish");
			expect(result.isError).toBe(true);
			expect(JSON.stringify(result.result.content)).toContain("Ask interrupted by message");
			expect(mock.calls).toHaveLength(2);
		} finally {
			clearTimeout(timer);
		}
	});

	it("does not emit terminal notifications for non-terminal prompt surfaces", async () => {
		const notify = spyOn(terminalSession, "notifyTerminal").mockImplementation(() => {});
		await ask({ formDialog: async () => ({ data: { store: "sqlite" } }) }, DB_FORM, {
			hasUI: false,
			canPromptUser: true,
			settings: Settings.isolated({ "ask.notify": "on" }),
		});
		expect(notify).not.toHaveBeenCalled();
	});
});

describe("AskTool without a form surface", () => {
	it("asks and returns the only field when its wrapping label names it with for", async () => {
		const input = vi.fn<Input>(async () => "Ship it");
		const result = await ask(
			{ input },
			`<form><label for="probe">Anything to add? <input id="probe" name="probe"></label></form>`,
		);

		expect(input.mock.calls.map(([title]) => title)).toEqual(["Anything to add?"]);
		expect(result.details?.answers).toEqual([{ name: "probe", question: "Anything to add?", answer: "Ship it" }]);
	});

	it("asks each named field in order and builds the form data", async () => {
		const selects: { title: string; options: (string | undefined)[]; initialIndex?: number }[] = [];
		const select: Select = async (title, options, dialogOptions) => {
			selects.push({ title, options: options.map(label), initialIndex: dialogOptions?.initialIndex });
			if (title === "Session store") return "Redis";
			// Checkbox loop: tick Metrics, untick Logs, then finish.
			const ticks = selects.filter(call => call.title.endsWith("Telemetry")).length;
			if (ticks === 1) return "Metrics";
			if (ticks === 2) return "Logs";
			return options.map(label).find(option => option?.endsWith("Done selecting"));
		};
		const input = vi.fn<Input>(async () => "7");
		const editor = vi.fn<Editor>(async () => "Keep it simple");
		const result = await ask(
			{ select, input, editor },
			`<form>
  <input type="hidden" name="version" value="2">
  <fieldset>
    <legend>Session store</legend>
    <label><input type="radio" name="store" value="sqlite"> SQLite</label>
    <label><input type="radio" name="store" value="redis" checked> Redis</label>
  </fieldset>
  <fieldset>
    <legend>Telemetry</legend>
    <label><input type="checkbox" name="telemetry" value="logs" checked> Logs</label>
    <label><input type="checkbox" name="telemetry" value="metrics"> Metrics</label>
  </fieldset>
  <label>Lifetime (days) <input type="number" name="ttl" placeholder="30"></label>
  <label>Notes <textarea name="notes">draft</textarea></label>
</form>`,
		);

		expect(selects[0]).toEqual({
			title: "Session store",
			options: ["SQLite", "Redis", "Other (type your own)"],
			initialIndex: 1,
		});
		expect(input.mock.calls[0]?.slice(0, 2)).toEqual(["Lifetime (days)", "30"]);
		expect(editor.mock.calls[0]?.slice(0, 2)).toEqual(["Notes", "draft"]);
		expect(JSON.parse(text(result)?.replace("User answers:\n", "") ?? "")).toEqual({
			version: "2",
			store: "redis",
			telemetry: ["metrics"],
			ttl: 7,
			notes: "Keep it simple",
		});
	});

	it("titles each prompt with the form text around its field", async () => {
		const select = vi.fn<Select>(async () => "Share it");
		const input = vi.fn<Input>(async () => "4");
		await ask(
			{ select, input },
			`<form>
  <p>Both jobs read the same base image.</p>
  <ul><li>build: needs the toolchain</li><li>test: only the runtime</li></ul>
  <pre>FROM debian:12</pre>
  <table><tr><th>Job</th><th>Time</th></tr><tr><td>build</td><td>4m</td></tr></table>
  <p>How should these two jobs use the image?</p>
  <label><input type="radio" name="mode" value="share" checked> Share it</label>
  <label><input type="radio" name="mode" value="split"> Split it</label>
  <fieldset><legend>Caching</legend>
    <p>Layers are cached per runner.</p>
    <label>Cache size (GB) <input type="number" name="cache"></label>
  </fieldset>
  <p>Both answers can change later.</p>
</form>`,
		);

		// The paragraph right before the group is its question, so it shows once, last.
		expect(select.mock.calls[0]?.[0]).toBe(
			[
				"Both jobs read the same base image.",
				"- build: needs the toolchain\n- test: only the runtime",
				"FROM debian:12",
				"Job | Time\nbuild | 4m",
				"How should these two jobs use the image?",
			].join("\n\n"),
		);
		// A later field shows only the text since the previous one, plus what follows the last field.
		expect(input.mock.calls[0]?.[0]).toBe(
			["Caching", "Layers are cached per runner.", "Both answers can change later.", "Cache size (GB)"].join("\n\n"),
		);
	});

	it("keeps the text before a field that sits between another group's options with that field", async () => {
		const titles: string[] = [];
		const select: Select = async (title, options) => {
			titles.push(title);
			return label(options[0]);
		};
		await ask(
			{ select },
			`<form>
  <label><input type="radio" name="plan" value="basic" checked> Basic</label>
  <p>Choose a compliant region</p>
  <label>Region <select name="region"><option value="us">US</option><option value="eu">EU</option></select></label>
  <label><input type="radio" name="plan" value="premium"> Premium</label>
</form>`,
		);

		expect(titles).toEqual(["plan", "Choose a compliant region\n\nRegion"]);
	});

	it("takes a radio's typed Other text as its value and appends a checkbox group's", async () => {
		const selects: { title: string; checked?: readonly number[] }[] = [];
		const picks = ["Other (type your own)", "Other (type your own)", "CI", "Other (type your own)"];
		const select: Select = async (title, options, dialogOptions) => {
			selects.push({ title, checked: dialogOptions?.checkedIndices });
			return picks.shift() ?? options.map(label).find(option => option?.endsWith("Done selecting"));
		};
		// A blank Other answer returns to the options.
		const typed = ["  ", " MySQL 8 ", "terraform"];
		const input = vi.fn<Input>(async () => typed.shift());
		const result = await ask(
			{ select, input },
			`<form>
  <p>Replica policy: retain one database in each region.</p>
  <fieldset><legend>Database</legend>
    <label><input type="radio" name="db" value="postgres" checked> Postgres</label>
    <label><input type="radio" name="db" value="sqlite"> SQLite</label>
  </fieldset>
  <fieldset><legend>Tools</legend>
    <p>Automation rules must be audited.</p>
    <label><input type="checkbox" name="tools" value="ci"> CI</label>
    <label><input type="checkbox" name="tools" value="lint"> Lint</label>
  </fieldset>
</form>`,
		);

		expect(input.mock.calls.map(call => call[0])).toEqual([
			"Replica policy: retain one database in each region.\n\nDatabase",
			"Replica policy: retain one database in each region.\n\nDatabase",
			"Tools\n\nAutomation rules must be audited.",
		]);
		expect(selects.at(-1)?.checked).toEqual([0, 2]);
		expect(JSON.parse(text(result)?.replace("User answers:\n", "") ?? "")).toEqual({
			db: "MySQL 8",
			tools: ["ci", "terraform"],
		});
	});

	it("re-asks a text field with its validation error until the answer is valid", async () => {
		const titles: string[] = [];
		const answers = ["", "abc", "12"];
		const input: Input = async title => {
			titles.push(title);
			return answers.shift();
		};
		const result = await ask(
			{ input },
			`<form><label>Port <input type="number" name="port" required></label></form>`,
		);

		expect(titles).toHaveLength(3);
		expect(titles[0]).toBe("Port");
		expect(titles[1]).not.toBe("Port");
		expect(titles[2]).not.toBe("Port");
		expect(result.details?.answers).toEqual([{ name: "port", question: "Port", answer: "12" }]);
	});

	it("omits a lone checkbox the user leaves unchecked", async () => {
		const select: Select = async (_title, options) =>
			options.map(label).find(option => option?.endsWith("Done selecting"));
		const result = await ask(
			{ select },
			`<form><label><input type="checkbox" name="force" value="yes"> Force push</label></form>`,
		);

		expect(text(result)).toBe("User answers:\n{}");
	});

	it("aborts the turn when the user cancels a later field", async () => {
		const abort = vi.fn();
		const outcome = ask({ select: async () => "SQLite", editor: async () => undefined, abort });

		await expect(outcome).rejects.toBeInstanceOf(ToolAbortError);
		expect(abort).toHaveBeenCalledTimes(1);
	});
});

describe("AskTool without an interactive UI", () => {
	it.each([false, true])(
		"only aborts headless cells without a final-message fallback (%s)",
		async advertiseHeadlessAsk => {
			const abort = vi.fn();
			const outcome = new AskTool(createSession({ hasUI: false, advertiseHeadlessAsk })).execute(
				"headless",
				{ html: DB_FORM },
				undefined,
				undefined,
				{ hasUI: false, abort } as unknown as AgentToolContext,
			);
			if (advertiseHeadlessAsk) await expect(outcome).rejects.toBeInstanceOf(ToolError);
			else await expect(outcome).rejects.toThrow(new ToolAbortError("Ask tool requires interactive mode"));
			expect(abort).toHaveBeenCalledTimes(advertiseHeadlessAsk ? 0 : 1);
		},
	);
});

describe("recoverAskHtml", () => {
	it("recovers the form of an html call, a bare string and a legacy question call", () => {
		expect(recoverAskHtml({ html: DB_FORM })).toBe(DB_FORM);
		expect(recoverAskHtml("<form></form>")).toBe("<form></form>");
		const legacy = recoverAskHtml({
			questions: [
				{ id: "db", question: "Which <db>?", options: [{ label: "pg" }, { label: "sqlite" }], recommended: 1 },
			],
		});
		expect(legacy).toBe(
			'<form><fieldset><legend>Which &lt;db&gt;?</legend><label><input type="radio" name="db" value="pg"> pg</label><label><input type="radio" name="db" value="sqlite" checked> sqlite</label></fieldset></form>',
		);
		expect(recoverAskHtml({ questions: [{ id: "q" }] })).toBeUndefined();
	});
});

describe("AskTool option note images", () => {
	const image = { type: "image" as const, data: TINY_PNG_BASE64, mimeType: "image/png" };
	const second = { type: "image" as const, data: "second-image", mimeType: "image/jpeg" };
	const notes = [
		{
			name: "store",
			question: "Session store",
			option: "Redis",
			value: "redis",
			text: "see [Image #1, 1x1]",
			images: [image],
		},
		{
			name: "ttl",
			question: "Lifetime (days)",
			option: "7",
			value: "7",
			text: "and [Image #1, 2x2]",
			images: [second],
		},
	];

	it("sends note images after the text with markers numbered across notes", async () => {
		const tagged = tagImageAttachmentSource(image, "/tmp/shot.png", "image");
		const formDialog = vi.fn<FormDialog>(async () => ({
			data: { store: "redis" },
			notes: [{ ...notes[0]!, images: [tagged] }, notes[1]!],
		}));
		const result = await ask({ formDialog });

		expect(result.content).toEqual([
			{
				type: "text",
				text: `User answers:\n${JSON.stringify({ store: "redis" }, null, 2)}\nOption notes:\n- Session store: Redis [store="redis"] — see [Image #1, 1x1]\n- Lifetime (days): 7 [ttl="7"] — and [Image #2, 2x2]`,
			},
			{ type: "text", text: expect.stringContaining("/tmp/shot.png") },
			image,
			second,
		]);
		expect(result.details?.notes).toEqual([
			{ name: "store", question: "Session store", option: "Redis", value: "redis", text: "see [Image #1, 1x1]" },
			{ name: "ttl", question: "Lifetime (days)", option: "7", value: "7", text: "and [Image #2, 2x2]" },
		]);
	});

	describe("for a text-only model", () => {
		const visionModel = buildModel({
			id: "gpt-4o",
			name: "GPT-4o",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
			reasoning: false,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 4096,
		});
		const textModel: Model<Api> = { ...visionModel, id: "gpt-4.1-mini", input: ["text"] };
		let tempDir: TempDir;

		beforeEach(async () => {
			tempDir = await TempDir.create("@omp-ask-describe-");
			vi.spyOn(ai, "completeSimple").mockImplementation(
				(async () =>
					({
						role: "assistant",
						api: visionModel.api,
						provider: visionModel.provider,
						model: visionModel.id,
						usage: {
							input: 1,
							output: 1,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 2,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: Date.now(),
						content: [{ type: "text", text: "A red banner reading ZEBRA 42." }],
					}) satisfies AssistantMessage) as unknown as typeof ai.completeSimple,
			);
		});

		afterEach(async () => {
			await tempDir.remove();
		});

		function run(model: Model<Api>, getApiKey: () => Promise<string | undefined> = async () => "test-key") {
			return ask({ formDialog: async () => ({ data: { store: "redis" }, notes: [notes[0]!] }) }, DB_FORM, {
				getActiveModel: () => model,
				getArtifactsDir: () => tempDir.path(),
				getSessionId: () => "session",
				modelRegistry: {
					getAvailable: () => [visionModel],
					getApiKey,
					resolver: () => async () => "test-key",
				} as unknown as ToolSession["modelRegistry"],
			});
		}

		it("follows each note image with a vision-model description", async () => {
			const result = await run(textModel);

			expect(result.content.slice(1)).toEqual([
				image,
				{ type: "text", text: expect.stringContaining("A red banner reading ZEBRA 42.") },
			]);
		});

		it("keeps the answer and its images when describing them fails", async () => {
			const result = await run(textModel, async () => {
				throw new Error("credential lookup failed");
			});

			expect(result.content.slice(1)).toEqual([image]);
		});
	});
});

describe("AskTool answered by an extension", () => {
	type Channel = NonNullable<AgentToolContext["extensionAsk"]>;
	const channel = (answerOnOpen?: ExtensionAskAnswer) => {
		const pending = new PendingInteractions();
		const requested: AskRequestedEvent[] = [];
		const resolved: AskResolvedEvent[] = [];
		const extensionAsk: Channel = {
			async open(event, accept, signal) {
				// As the runner's channel does: the dialog's signal closes the pending form.
				const prompt = pending.openAsk(event, accept, signal);
				requested.push(event);
				if (answerOnOpen !== undefined) pending.resolveAsk(event.askId, answerOnOpen);
				return prompt;
			},
			async resolved(event) {
				resolved.push(event);
			},
		};
		return { pending, requested, resolved, extensionAsk };
	};
	const withChannel = (context: AgentToolContext, extensionAsk: Channel, notify = vi.fn()): AgentToolContext => {
		context.extensionAsk = extensionAsk;
		(context.ui as { notify?: unknown }).notify = notify;
		return context;
	};

	it("reports the form's fields and closes the open dialog when the extension answers first", async () => {
		const ext = channel();
		const opened = Promise.withResolvers<AbortSignal | undefined>();
		const select = vi.fn<Select>(async (_title, _options, dialogOptions) => {
			opened.resolve(dialogOptions?.signal);
			await new Promise<void>(resolve => dialogOptions?.signal?.addEventListener("abort", () => resolve()));
			return undefined;
		});
		const notify = vi.fn();
		const outcome = new AskTool(createSession()).execute(
			"call-ext-ask",
			{ html: DB_FORM },
			undefined,
			undefined,
			withChannel(createContext({ select }), ext.extensionAsk, notify),
		);
		const signal = await opened.promise;

		expect(ext.requested[0]?.fields).toEqual([
			{
				name: "store",
				kind: "choice",
				question: "Session store",
				required: false,
				multi: false,
				other: true,
				options: [
					{ value: "sqlite", label: "SQLite", disabled: false },
					{ value: "redis", label: "Redis", disabled: false },
				],
			},
			{ name: "ttl", kind: "text", question: "Lifetime (days)", required: false, type: "number", value: "30" },
		]);
		// Data the form cannot take is refused and leaves the form open.
		expect(ext.pending.resolveAsk(ext.requested[0]?.askId ?? "missing", { data: { missing: "x" } })).toBe(false);
		expect(ext.pending.resolveAsk(ext.requested[0]?.askId ?? "missing", { data: { ttl: "soon" } })).toBe(false);
		expect(ext.pending.resolveAsk(ext.requested[0]?.askId ?? "missing", { data: { store: "redis" } })).toBe(true);
		const result = await outcome;

		expect(signal?.aborted).toBe(true);
		expect(notify).toHaveBeenCalledWith("Question answered by extension", "info");
		// Fields the extension left out keep their defaults.
		expect(text(result)).toBe(`User answers:\n${JSON.stringify({ store: "redis", ttl: 30 }, null, 2)}`);
		expect(ext.resolved).toEqual([
			{
				type: "ask_resolved",
				sessionId: "",
				askId: ext.requested[0]!.askId,
				toolCallId: "call-ext-ask",
				answered: true,
				by: "extension",
			},
		]);
		expect(ext.pending.resolveAsk(ext.requested[0]?.askId ?? "missing", { data: {} })).toBe(false);
	});

	it("an answer given while handling the request skips the dialog", async () => {
		const ext = channel({ data: { store: "mongo", ttl: 7 } });
		const result = await new AskTool(createSession()).execute(
			"call-ext-early",
			{ html: DB_FORM },
			undefined,
			undefined,
			withChannel(createContext({}), ext.extensionAsk),
		);
		// "mongo" is not an option: it is the field's Other answer.
		expect(text(result)).toBe(`User answers:\n${JSON.stringify({ store: "mongo", ttl: 7 }, null, 2)}`);
		expect(ext.resolved[0]).toMatchObject({ answered: true, by: "extension" });
	});

	it("reports a deck's cards and takes a boolean per card, leaving an unanswered card skipped", async () => {
		const ext = channel();
		const opened = Promise.withResolvers<void>();
		const select = vi.fn<Select>(async (_title, _options, dialogOptions) => {
			opened.resolve();
			const closed = Promise.withResolvers<void>();
			dialogOptions?.signal?.addEventListener("abort", () => closed.resolve());
			await closed.promise;
			return undefined;
		});
		const outcome = new AskTool(createSession()).execute(
			"call-ext-deck",
			{ html: DECK_FORM },
			undefined,
			undefined,
			withChannel(createContext({ select }), ext.extensionAsk),
		);
		await opened.promise;
		const askId = ext.requested[0]?.askId ?? "missing";
		expect(ext.requested[0]?.fields).toEqual([
			{
				name: "n_plus_one",
				kind: "card",
				question: "N+1 queries in /orders",
				required: false,
				yes: "Fix",
				no: "Ignore",
			},
			{
				name: "stale_badge",
				kind: "card",
				question: "Badge count lags after logout",
				required: false,
				yes: "Fix",
				no: "Ignore",
			},
			{ name: "flaky", kind: "card", question: "Flaky upload test", required: false, yes: "Fix", no: "Ignore" },
		]);
		// A card takes only its sides.
		expect(ext.pending.resolveAsk(askId, { data: { n_plus_one: "Fix" } })).toBe(false);
		expect(ext.pending.resolveAsk(askId, { data: { n_plus_one: true, stale_badge: false } })).toBe(true);
		const body = text(await outcome)!;
		expect(JSON.parse(body.slice(body.indexOf("{")))).toEqual({ n_plus_one: true, stale_badge: false });
	});

	it("an extension's cancel cancels like the user's", async () => {
		const ext = channel("cancel");
		const abort = vi.fn();
		await expect(
			new AskTool(createSession()).execute(
				"call-ext-cancel",
				{ html: DB_FORM },
				undefined,
				undefined,
				withChannel(createContext({ abort }), ext.extensionAsk),
			),
		).rejects.toBeInstanceOf(ToolAbortError);
		expect(abort).toHaveBeenCalled();
		expect(ext.resolved[0]).toMatchObject({ answered: false, by: "extension" });
	});

	it("an answer given while the call is aborted takes the abort path", async () => {
		const turn = new AbortController();
		const pending = new PendingInteractions();
		const resolved: AskResolvedEvent[] = [];
		const extensionAsk: Channel = {
			async open(event, accept) {
				const prompt = pending.openAsk(event, accept);
				pending.resolveAsk(event.askId, { data: { store: "redis" } });
				turn.abort();
				return prompt;
			},
			async resolved(event) {
				resolved.push(event);
			},
		};
		await expect(
			new AskTool(createSession()).execute(
				"call-ext-aborted",
				{ html: DB_FORM },
				turn.signal,
				undefined,
				withChannel(createContext({}), extensionAsk),
			),
		).rejects.toThrow("Ask input was cancelled");
		expect(resolved[0]).toMatchObject({ answered: false, by: "user" });
	});

	describe("choice answers", () => {
		const CHOICES = `<form>
  <fieldset><legend>Tags</legend>
    <label><input type="checkbox" name="tags" value="a" checked> A</label>
    <label><input type="checkbox" name="tags" value="b"> B</label>
    <label><input type="checkbox" name="tags" value="c" disabled> C</label>
  </fieldset>
  <label>Region <select name="region"><option value="eu">EU</option><option value="us">US</option></select></label>
  <label><input type="checkbox" name="agree" value="yes" checked> Agree</label>
</form>`;
		const answer = async (data: ExtensionAskData) => {
			const ext = channel();
			const opened = Promise.withResolvers<void>();
			const select = vi.fn<Select>(async (_title, _options, dialogOptions) => {
				opened.resolve();
				await new Promise<void>(resolve => dialogOptions?.signal?.addEventListener("abort", () => resolve()));
				return undefined;
			});
			const outcome = new AskTool(createSession()).execute(
				"call-choices",
				{ html: CHOICES },
				undefined,
				undefined,
				withChannel(createContext({ select }), ext.extensionAsk),
			);
			await opened.promise;
			const accepted = ext.pending.resolveAsk(ext.requested[0]?.askId ?? "missing", { data });
			if (!accepted) ext.pending.resolveAsk(ext.requested[0]?.askId ?? "missing", "cancel");
			const result = await outcome.catch(() => undefined);
			return { accepted, result };
		};

		it("rejects a disabled option", async () => {
			expect((await answer({ tags: ["c"] })).accepted).toBe(false);
		});
		it("rejects more than one Other value in a multi field", async () => {
			expect((await answer({ tags: ["a", "x", "y"] })).accepted).toBe(false);
		});
		it("rejects an Other value when the field offers none", async () => {
			expect((await answer({ region: "asia" })).accepted).toBe(false);
		});
		it("accepts one Other value beside options, and an empty array clears the group", async () => {
			const other = await answer({ tags: ["b", "x"] });
			expect(other.accepted).toBe(true);
			expect(text(other.result!)).toContain(
				JSON.stringify({ tags: ["b", "x"], region: "eu", agree: "yes" }, null, 2),
			);
			const cleared = await answer({ tags: [] });
			expect(cleared.accepted).toBe(true);
			expect(text(cleared.result!)).toContain(JSON.stringify({ region: "eu", agree: "yes" }, null, 2));
		});
		it("an empty array unchecks a preselected lone checkbox, and [value] keeps it checked", async () => {
			const unchecked = await answer({ agree: [] });
			expect(unchecked.accepted).toBe(true);
			expect(text(unchecked.result!)).toContain(JSON.stringify({ tags: ["a"], region: "eu" }, null, 2));
			const checked = await answer({ agree: ["yes"] });
			expect(checked.accepted).toBe(true);
			expect(text(checked.result!)).toContain(JSON.stringify({ tags: ["a"], region: "eu", agree: "yes" }, null, 2));
			expect((await answer({ agree: ["yes", "no"] })).accepted).toBe(false);
		});
		/** Opens `html` in a form dialog that waits, and returns whether each extension answer is accepted. */
		const openForm = async (html: string) => {
			const ext = channel();
			const opened = Promise.withResolvers<void>();
			const formDialog = vi.fn<FormDialog>(async (_html, options) => {
				opened.resolve();
				const closed = Promise.withResolvers<void>();
				options?.signal?.addEventListener("abort", () => closed.resolve());
				await closed.promise;
				return undefined;
			});
			const outcome = new AskTool(createSession()).execute(
				"call-form",
				{ html },
				undefined,
				undefined,
				withChannel(createContext({ formDialog }), ext.extensionAsk),
			);
			await opened.promise;
			const askId = ext.requested[0]?.askId ?? "missing";
			return {
				accepts: (data: ExtensionAskData) => ext.pending.resolveAsk(askId, { data }),
				result: outcome,
				close: async () => {
					ext.pending.resolveAsk(askId, "cancel");
					await outcome.catch(() => undefined);
				},
			};
		};
		it("unchecking a checkbox leaves its hidden fallback, as the dialog would", async () => {
			const html = `<form>
  <input type="hidden" name="agree" value="no">
  <label><input type="checkbox" name="agree" value="yes" checked> Agree</label>
</form>`;
			const unchecked = await openForm(html);
			expect(unchecked.accepts({ agree: [] })).toBe(true);
			expect(text(await unchecked.result)).toContain(JSON.stringify({ agree: "no" }, null, 2));
			// Left unchecked, the fallback is what the name submits, not an option the checkbox lacks.
			const untouched = await openForm(html.replace(" checked>", ">"));
			expect(untouched.accepts({})).toBe(true);
			expect(text(await untouched.result)).toContain(JSON.stringify({ agree: "no" }, null, 2));
		});
		it("accepts choosing the option a hidden fallback also holds", async () => {
			const form = await openForm(`<form>
  <input type="hidden" name="plan" value="pro">
  <fieldset><legend>Plan</legend>
    <label><input type="radio" name="plan" value="free" required> Free</label>
    <label><input type="radio" name="plan" value="pro"> Pro</label>
  </fieldset>
</form>`);
			// Left alone, the required group answers nothing even though the fallback holds `pro`.
			expect(form.accepts({})).toBe(false);
			expect(form.accepts({ plan: "pro" })).toBe(true);
			expect(text(await form.result)).toContain(JSON.stringify({ plan: "pro" }, null, 2));
		});
		it("accepts a required radio group's option whose value is empty", async () => {
			const form = await openForm(`<form>
  <fieldset><legend>Tier</legend>
    <label><input type="radio" name="tier" value="" required> None</label>
    <label><input type="radio" name="tier" value="gold"> Gold</label>
  </fieldset>
</form>`);
			expect(form.accepts({ tier: "" })).toBe(true);
			expect(text(await form.result)).toContain(JSON.stringify({ tier: "" }, null, 2));
		});
		it("refuses an answer to a name several controls share, or that leaves its shared default invalid", async () => {
			const form = await openForm(`<form>
  <label>Contact <input type="email" name="contact" required></label>
  <label>Contact <select name="contact"><option value="phone">Phone</option></select></label>
  <label>Region <select name="region"><option value="eu">EU</option><option value="us">US</option></select></label>
</form>`);
			// The select's option would skip the email field's validation.
			expect(form.accepts({ contact: "phone" })).toBe(false);
			// Left alone, the select's default `phone` is what the name submits: still not a valid email.
			expect(form.accepts({})).toBe(false);
			expect(form.accepts({ region: "us" })).toBe(false);
			await form.close();
		});
		it("refuses a shared choice default that an earlier choice does not offer", async () => {
			// A select offers no Other answer, so the later select's `enterprise` is not one of its values.
			const form = await openForm(`<form>
  <label>Plan <select name="plan"><option value="free">Free</option><option value="pro">Pro</option></select></label>
  <label>Plan <select name="plan"><option value="enterprise">Enterprise</option></select></label>
  <label>Region <select name="region"><option value="eu">EU</option><option value="us">US</option></select></label>
</form>`);
			expect(form.accepts({})).toBe(false);
			expect(form.accepts({ region: "us" })).toBe(false);
			await form.close();
		});
		it("refuses a required select's empty placeholder", async () => {
			const form = await openForm(`<form>
  <label>Region <select name="region" required><option value="">Choose…</option><option value="eu">EU</option></select></label>
</form>`);
			expect(form.accepts({ region: "" })).toBe(false);
			expect(form.accepts({})).toBe(false);
			expect(form.accepts({ region: "eu" })).toBe(true);
			await form.close();
		});
	});

	it("a call aborted while its answer is being reported takes the abort path", async () => {
		const ext = channel({ data: { store: "redis" } });
		const turn = new AbortController();
		const reported = ext.extensionAsk.resolved;
		ext.extensionAsk.resolved = async event => {
			await reported(event);
			turn.abort();
		};
		await expect(
			new AskTool(createSession()).execute(
				"call-ext-reported",
				{ html: DB_FORM },
				turn.signal,
				undefined,
				withChannel(createContext({}), ext.extensionAsk),
			),
		).rejects.toThrow("Ask input was cancelled");
	});

	it("two pending forms with the same tool call id are answered separately", async () => {
		const ext = channel();
		let opened = 0;
		const bothOpen = Promise.withResolvers<void>();
		const select = vi.fn<Select>(async (_title, _options, dialogOptions) => {
			if (++opened === 2) bothOpen.resolve();
			await new Promise<void>(resolve => dialogOptions?.signal?.addEventListener("abort", () => resolve()));
			return undefined;
		});
		const ask = () =>
			new AskTool(createSession()).execute(
				"call-dup",
				{ html: DB_FORM },
				undefined,
				undefined,
				withChannel(createContext({ select }), ext.extensionAsk),
			);
		const first = ask();
		const second = ask();
		await bothOpen.promise;
		const [a, b] = ext.requested;
		expect(a!.askId).not.toBe(b!.askId);
		expect(ext.pending.resolveAsk(a!.askId, { data: { store: "redis" } })).toBe(true);
		expect(ext.pending.pendingAsks().map(form => form.askId)).toEqual([b!.askId]);
		expect(ext.pending.resolveAsk(b!.askId, { data: { store: "sqlite" } })).toBe(true);
		expect(text(await first)).toContain('"store": "redis"');
		expect(text(await second)).toContain('"store": "sqlite"');
	});

	it("cancelling while an ask_resolved handler awaits does not wait for it", async () => {
		const ext = channel();
		const turn = new AbortController();
		const reported: AskResolvedEvent[] = [];
		// An `ask_resolved` handler stuck on remote work that ignores every signal.
		ext.extensionAsk.resolved = async event => {
			reported.push(event);
			turn.abort();
			await Promise.withResolvers<void>().promise;
		};
		const formDialog = vi.fn<FormDialog>(async () => ({ data: { store: "sqlite", ttl: 7 } }));
		const outcome = new AskTool(createSession()).execute(
			"call-resolved-held",
			{ html: DB_FORM },
			turn.signal,
			undefined,
			withChannel(createContext({ formDialog }), ext.extensionAsk),
		);
		await expect(outcome).rejects.toThrow("Ask input was cancelled");
		expect(reported).toHaveLength(1);
	});

	it("a pending listing carries the form's live signal", async () => {
		const ext = channel();
		const opened = Promise.withResolvers<void>();
		const select = vi.fn<Select>(async (_title, _options, dialogOptions) => {
			opened.resolve();
			const closed = Promise.withResolvers<void>();
			dialogOptions?.signal?.addEventListener("abort", () => closed.resolve());
			await closed.promise;
			return undefined;
		});
		const turn = new AbortController();
		const outcome = new AskTool(createSession()).execute(
			"call-listed",
			{ html: DB_FORM },
			turn.signal,
			undefined,
			withChannel(createContext({ select }), ext.extensionAsk),
		);
		await opened.promise;
		// An extension that connects mid-form only has the listing to cancel its remote work.
		const [listed] = ext.pending.pendingAsks();
		expect(listed?.signal?.aborted).toBe(false);
		turn.abort();
		await outcome.catch(() => undefined);
		expect(listed?.signal?.aborted).toBe(true);
		expect(ext.pending.pendingAsks()).toEqual([]);
	});

	it("a timeout is reported as unanswered even when the form's values are valid", async () => {
		const ext = channel();
		const formDialog = vi.fn<FormDialog>(async () => ({ data: { store: "sqlite", ttl: 30 }, timedOut: true }));
		await new AskTool(createSession()).execute(
			"call-timeout",
			{ html: DB_FORM },
			undefined,
			undefined,
			withChannel(createContext({ formDialog }), ext.extensionAsk),
		);
		expect(ext.resolved[0]).toMatchObject({ answered: false, by: "user" });
	});

	it("once the user answers, the extension can no longer", async () => {
		const ext = channel();
		const formDialog = vi.fn<FormDialog>(async () => ({ data: { store: "sqlite", ttl: 1 } }));
		await new AskTool(createSession()).execute(
			"call-user-ask",
			{ html: DB_FORM },
			undefined,
			undefined,
			withChannel(createContext({ formDialog }), ext.extensionAsk),
		);
		expect(ext.resolved[0]).toMatchObject({ answered: true, by: "user" });
		expect(ext.pending.resolveAsk(ext.requested[0]?.askId ?? "missing", { data: {} })).toBe(false);
		expect(ext.pending.pendingAsks()).toEqual([]);
	});
});

const DECK_FORM = `<form>
  <p>Which findings should I fix?</p>
  <booldeck yes="Fix" no="Ignore">
    <card name="n_plus_one"><p>N+1 queries in /orders</p><p>12 queries per page.</p></card>
    <card name="stale_badge"><p>Badge count lags after logout</p></card>
    <card name="flaky"><p>Flaky upload test</p></card>
  </booldeck>
</form>`;

describe("AskTool booldeck deck", () => {
	it("returns swiped cards as booleans, a skipped card left out, each answer shown as its side's label", async () => {
		const formDialog = vi.fn<FormDialog>(async () => ({ data: { n_plus_one: true, stale_badge: false } }));
		const result = await new AskTool(createSession()).execute(
			"call-deck",
			{ html: DECK_FORM },
			undefined,
			undefined,
			createContext({ formDialog }),
		);
		const body = text(result)!;
		expect(JSON.parse(body.slice(body.indexOf("{")))).toEqual({ n_plus_one: true, stale_badge: false });
		expect(result.details?.answers).toEqual([
			{ name: "n_plus_one", question: "N+1 queries in /orders", answer: "Fix" },
			{ name: "stale_badge", question: "Badge count lags after logout", answer: "Ignore" },
			{ name: "flaky", question: "Flaky upload test", answer: "" },
		]);
	});

	it("asks card by card without a form surface, the first card titled with the form's text", async () => {
		const titles: string[] = [];
		const picks = ["Fix", "Skip", "Ignore"];
		const select = vi.fn<Select>(async (title, options) => {
			titles.push(title);
			expect(options.map(label)).toEqual(["Fix", "Ignore", "Skip"]);
			return picks.shift();
		});
		const result = await new AskTool(createSession()).execute(
			"call-deck-fallback",
			{ html: DECK_FORM },
			undefined,
			undefined,
			createContext({ select }),
		);
		const body = text(result)!;
		expect(JSON.parse(body.slice(body.indexOf("{")))).toEqual({ n_plus_one: true, flaky: false });
		expect(titles[0]).toBe("Which findings should I fix?\n\n12 queries per page.\n\nN+1 queries in /orders");
		expect(titles[1]).toBe("Badge count lags after logout");
	});

	it("refuses a deck beside other controls or with an unnamed card, naming each problem", async () => {
		const formDialog = vi.fn<FormDialog>();
		const html = `<form><booldeck><card><p>No name here</p></card></booldeck><label>Why <input name="why"></label></form>`;
		const result = await new AskTool(createSession()).execute(
			"call-deck-bad",
			{ html },
			undefined,
			undefined,
			createContext({ formDialog }),
		);
		expect(formDialog).not.toHaveBeenCalled();
		const body = text(result)!;
		expect(body).toContain("other controls (why)");
		expect(body).toContain("Cards without a `name`: No name here.");
		expect(body).not.toContain("sharing a name");
	});
});
