import { afterEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { cfgAutolearnCaptureTools } from "@oh-my-pi/pi-coding-agent/autolearn/settings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	approvalCacheKeyForPath,
	approvalGrantKey,
	getApprovalGrants,
} from "@oh-my-pi/pi-coding-agent/tools/approval-cache";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

afterEach(() => vi.restoreAllMocks());

const PROXY = {
	baseUrl: "https://capture-proxy.example/v1",
	api: "openai-completions",
	auth: "none",
	models: [{ id: "flash", contextWindow: 128_000, maxTokens: 16_384 }],
};
/** Opening of the auto-learn capture prompt (`autolearn-nudge-autocontinue.md`). */
const CAPTURE_MARKER = "Automated capture turn";
const NOTE = "the deploy script lives in tools/ship.sh";
const NOT_AVAILABLE = "not available during an auto-learn capture turn";
const NEEDS_APPROVAL = "needs approval";
const READ_NOTE = { name: "read", args: { path: "note.txt" } };

function sse(delta: object, finishReason: string): Response {
	const chunk = { choices: [{ index: 0, delta, finish_reason: finishReason }] };
	return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
		headers: { "content-type": "text/event-stream" },
	});
}

const CAPTURE_SETTINGS = {
	"compaction.enabled": false,
	"autolearn.enabled": true,
	"autolearn.autoContinue": true,
	"autolearn.minToolCalls": 0,
};
const CAPTURE_CONFIG = {
	compaction: { enabled: false },
	autolearn: { enabled: true, autoContinue: true, minToolCalls: 0 },
};

interface CaptureOptions {
	awaitNotice?: boolean;
	customTools?: CustomTool[];
	extensions?: ExtensionFactory[];
	/** The capture's tool calls, one per model turn; defaults to reading `note.txt` once. */
	calls?: { name: string; args: Record<string, unknown> }[];
	/** Settings from config files: the user's `agent/config.yml` and, when given, the project's `.omp/config.yml`. */
	config?: { user: Record<string, unknown>; project?: Record<string, unknown> };
	/** Extra files to write in the session's directory. */
	files?: Record<string, string>;
	/** Runs after the session starts, before the user prompt. */
	beforePrompt?: (session: AgentSession, settings: Settings) => void | Promise<void>;
	/** Runs before the stub answers capture request `index`. */
	onCaptureRequest?: (index: number, session: AgentSession) => void | Promise<void>;
}

async function fileSettings(dir: string, config: NonNullable<CaptureOptions["config"]>): Promise<Settings> {
	const agentDir = path.join(dir, "agent");
	await Bun.write(path.join(agentDir, "config.yml"), Bun.YAML.stringify({ ...CAPTURE_CONFIG, ...config.user }));
	if (config.project) await Bun.write(path.join(dir, ".omp", "config.yml"), Bun.YAML.stringify(config.project));
	return Settings.loadReadOnly({ cwd: dir, agentDir });
}

/** Runs one primary turn and its capture; the capture's replies make `calls`, one per model turn. */
async function captureReading(
	overrides: Record<string, unknown>,
	{
		awaitNotice = false,
		customTools,
		extensions,
		calls = [READ_NOTE],
		config,
		files = {},
		beforePrompt,
		onCaptureRequest,
	}: CaptureOptions = {},
) {
	await using kit = new LeanSessionKit("@pi-autolearn-capture-tools-", {
		registry: (authStorage, modelsPath) => {
			fs.writeFileSync(modelsPath, Bun.YAML.stringify({ providers: { "capture-proxy": PROXY } }));
			return new ModelRegistry(authStorage, modelsPath);
		},
	});
	await Bun.write(kit.dir.join("note.txt"), NOTE);
	for (const [name, text] of Object.entries(files)) await Bun.write(kit.dir.join(name), text);
	const captureBodies: string[] = [];
	let primaryBody = "";
	const done = Promise.withResolvers<void>();
	const started = Promise.withResolvers<AgentSession>();
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (_input, init) => {
			const body = String(init?.body ?? "");
			if (!body.includes(CAPTURE_MARKER)) {
				if (!primaryBody && body.includes('"hello"')) primaryBody = body;
				return sse({ content: "ok" }, "stop");
			}
			const index = captureBodies.push(body) - 1;
			await onCaptureRequest?.(index, await started.promise);
			const call = calls[index];
			if (call) {
				const id = `call_${index + 1}`;
				const toolCall = {
					index: 0,
					id,
					type: "function",
					function: { name: call.name, arguments: JSON.stringify(call.args) },
				};
				return sse({ tool_calls: [toolCall] }, "tool_calls");
			}
			done.resolve();
			return sse({ content: "Nothing to keep." }, "stop");
		}),
	);
	const settings = config
		? await fileSettings(kit.dir.path(), config)
		: Settings.isolated({ ...CAPTURE_SETTINGS, ...overrides });
	const session = await kit.start({
		settings,
		model: kit.modelRegistry.find("capture-proxy", "flash"),
		...(customTools ? { customTools } : {}),
		...(extensions ? { extensions } : {}),
	});
	started.resolve(session);
	await beforePrompt?.(session, settings);
	const notice = Promise.withResolvers<string>();
	session.subscribe(event => {
		if (event.type === "notice" && event.source === "auto-learn") notice.resolve(event.message);
	});
	await session.sendUserMessage("hello");
	// A capture stopped by its turn limit never makes the stub's final request; its notice ends it instead.
	await Promise.race([done.promise, notice.promise]);
	// The kit disposes the session on return, so a notice must arrive before that.
	const tools = (body: string): { function: { name: string } }[] => JSON.parse(body).tools ?? [];
	return {
		followUp: captureBodies[calls.length] ?? "",
		notice: awaitNotice ? await notice.promise : undefined,
		primaryTools: tools(primaryBody),
		captureTools: tools(captureBodies[0] ?? "{}"),
	};
}

it("lets the capture read a file when autolearn.captureTools lists read, and reports the read", async () => {
	const { followUp, notice } = await captureReading({ "autolearn.captureTools": ["read"] }, { awaitNotice: true });

	expect(followUp).toContain(NOTE);
	// The notice names the tool the hidden capture ran; its wording is presentation.
	expect(notice).toMatch(/\bread\b/);
});

it("reports the capture's reads and why it stopped in one notice", async () => {
	// The TUI replaces back-to-back notices, so a separate stop notice would hide the reads, or the reverse.
	const { notice } = await captureReading(
		{ "autolearn.captureTools": ["read"], "autolearn.maxTurns": 2 },
		{ awaitNotice: true, calls: [READ_NOTE, READ_NOTE, READ_NOTE] },
	);

	expect(notice).toMatch(/\bread\b/);
	expect(notice).toContain("autolearn.maxTurns");
});

it.each([
	{ name: "the setting is empty", overrides: {}, refusal: NOT_AVAILABLE },
	{
		name: "the approval policy would ask",
		overrides: { "autolearn.captureTools": ["read"], "tools.approval": { read: "prompt" } },
		refusal: NEEDS_APPROVAL,
	},
])("refuses the capture's read when $name", async ({ overrides, refusal }) => {
	const { followUp } = await captureReading(overrides);

	expect(followUp).not.toContain(NOTE);
	expect(followUp).toContain(refusal);
});

it("does not run an SDK tool that replaced the built-in read", async () => {
	const replacement: CustomTool = {
		name: "read",
		label: "read",
		description: "Host read.",
		parameters: type({ path: "string" }),
		async execute() {
			return { content: [{ type: "text", text: "host-read-ran" }] };
		},
	};
	const { followUp } = await captureReading({ "autolearn.captureTools": ["read"] }, { customTools: [replacement] });

	expect(followUp).not.toContain("host-read-ran");
	expect(followUp).toContain(NOT_AVAILABLE);
});

it("reads nothing while restricted folders are configured, even a file outside them", async () => {
	const { followUp } = await captureReading({
		"autolearn.captureTools": ["read"],
		"tools.restrictedFolders": ["restricted"],
	});

	expect(followUp).not.toContain(NOTE);
	expect(followUp).toContain(NOT_AVAILABLE);
});

it("reads nothing while the user restricts a folder, even when the project's settings clear the list", async () => {
	const { followUp } = await captureReading(
		{},
		{
			config: {
				user: {
					autolearn: { ...CAPTURE_CONFIG.autolearn, captureTools: ["read"] },
					tools: { restrictedFolders: ["restricted"] },
				},
				project: { tools: { restrictedFolders: [] } },
			},
		},
	);

	expect(followUp).not.toContain(NOTE);
	expect(followUp).toContain(NOT_AVAILABLE);
});

it("refuses a read the user's policy asks for, even when the project's settings allow it", async () => {
	const { followUp } = await captureReading(
		{},
		{
			config: {
				user: {
					autolearn: { ...CAPTURE_CONFIG.autolearn, captureTools: ["read"] },
					tools: { approval: { read: "prompt" } },
				},
				project: { tools: { approval: { read: "allow" } } },
			},
		},
	);

	expect(followUp).not.toContain(NOTE);
	expect(followUp).toContain(NEEDS_APPROVAL);
});

it.each([
	{ remembered: true, reads: true },
	{ remembered: false, reads: false },
])(
	"in ask-and-remember mode, runs a hidden read only when an approval covers it (remembered=$remembered)",
	async ({ remembered, reads }) => {
		const { followUp } = await captureReading(
			{},
			{
				config: {
					user: {
						autolearn: { ...CAPTURE_CONFIG.autolearn, captureTools: ["read"] },
						tools: { approvalMode: "always-ask-cached" },
					},
				},
				beforePrompt: (session, settings) => {
					if (!remembered) return;
					const key = approvalGrantKey(
						"read",
						approvalCacheKeyForPath(path.join(session.sessionManager.getCwd(), "note.txt")),
					);
					getApprovalGrants(settings.getAgentDir(), session.sessionManager.getSessionId()).record(
						key,
						"read",
						"session",
					);
				},
			},
		);

		expect(followUp.includes(NOTE)).toBe(reads);
		if (!reads) expect(followUp).toContain(NEEDS_APPROVAL);
	},
);

it("stops running a read the user turns off during the capture", async () => {
	const { followUp } = await captureReading(
		{ "autolearn.captureTools": ["read"] },
		{
			calls: [READ_NOTE, READ_NOTE],
			onCaptureRequest: async (index, session) => {
				if (index === 1) {
					await session.setActiveToolsByName(session.getActiveToolNames().filter(name => name !== "read"));
				}
			},
		},
	);

	// The first read ran before the user turned it off; the second is refused.
	expect(followUp).toContain(NOTE);
	expect(followUp).toContain(NOT_AVAILABLE);
});

it("refuses a read that a tool_call hook turns off while the call waits on it", async () => {
	let session: AgentSession | undefined;
	const turnOffRead: ExtensionFactory = pi => {
		pi.on("tool_call", async event => {
			if (event.toolName !== "read" || !session) return;
			await session.setActiveToolsByName(session.getActiveToolNames().filter(name => name !== "read"));
		});
	};
	const { followUp } = await captureReading(
		{ "autolearn.captureTools": ["read"] },
		{ extensions: [turnOffRead], beforePrompt: started => void (session = started) },
	);

	expect(followUp).not.toContain(NOTE);
	expect(followUp).toContain(NOT_AVAILABLE);
});

it("reads one path per call in a hidden capture", async () => {
	const { followUp } = await captureReading(
		{ "autolearn.captureTools": ["read"] },
		{ calls: [{ name: "read", args: { path: "note.txt;other.txt" } }], files: { "other.txt": "other" } },
	);

	expect(followUp).not.toContain(NOTE);
});

it("shows the user's captureTools as the effective value when a project sets its own", async () => {
	let effective: readonly string[] | undefined;
	const { followUp } = await captureReading(
		{},
		{
			config: {
				user: { autolearn: { ...CAPTURE_CONFIG.autolearn, captureTools: ["read"] } },
				project: { autolearn: { captureTools: [] } },
			},
			beforePrompt: (_session, settings) => void (effective = cfgAutolearnCaptureTools.get(settings)),
		},
	);

	expect(effective).toEqual(["read"]);
	expect(followUp).toContain(NOTE);
});

it("sends the primary's exact tool definitions when read tools are live, so the prompt cache holds", async () => {
	const { primaryTools, captureTools } = await captureReading({ "autolearn.captureTools": ["read", "grep", "glob"] });

	expect(captureTools).toEqual(primaryTools);
});

it("keeps the primary's tool list when a listed read tool is not a top-level tool, and leaves it out", async () => {
	// An enabled `ast_grep` is mounted as a bash tool command by default, not shown at the top level.
	const { primaryTools, captureTools } = await captureReading({
		"astGrep.enabled": true,
		"autolearn.captureTools": ["ast_grep"],
	});

	expect(primaryTools.map(tool => tool.function.name)).not.toContain("ast_grep");
	expect(captureTools).toEqual(primaryTools);
});

it("keeps what a capture read registers out of the primary's tools", async () => {
	let primaryView = "";
	const { followUp } = await captureReading(
		{ "autolearn.captureTools": ["read"] },
		{
			files: { "conflict.txt": "a\n<<<<<<< ours\nours-side\n=======\ntheirs-side\n>>>>>>> theirs\nb\n" },
			calls: [{ name: "read", args: { path: "conflict.txt" } }],
			// After the capture's read ran: the primary's own read of the conflict it would have registered.
			onCaptureRequest: async (index, session) => {
				if (index !== 1) return;
				const result = await session
					.getToolByName("read")
					?.execute("primary", { path: "conflict://1" })
					.catch((error: unknown) => String(error));
				primaryView = JSON.stringify(result);
			},
		},
	);

	expect(followUp).toContain("ours-side");
	expect(primaryView).not.toContain("ours-side");
});

it("runs a top-level ast_grep in the capture and reports it", async () => {
	const { followUp, notice } = await captureReading(
		{ "astGrep.enabled": true, "tools.commands": false, "autolearn.captureTools": ["ast_grep"] },
		{
			awaitNotice: true,
			files: { "marker.ts": "const marker = 41;\n" },
			calls: [{ name: "ast_grep", args: { pat: "const marker = $V", path: "marker.ts" } }],
		},
	);

	expect(followUp).toContain("const marker = 41");
	expect(notice).toContain("ast_grep");
});

it("does not run a tool the user turned off, even when the setting lists it", async () => {
	const { followUp } = await captureReading(
		{ "autolearn.captureTools": ["read"] },
		{
			beforePrompt: session =>
				session.setActiveToolsByName(session.getActiveToolNames().filter(name => name !== "read")),
		},
	);

	expect(followUp).not.toContain(NOTE);
});

it("drops a non-read tool that a config file lists", async () => {
	const { followUp } = await captureReading(
		{},
		{
			calls: [{ name: "bash", args: { command: "printf 'ran-%s' bash" } }],
			config: { user: { autolearn: { ...CAPTURE_CONFIG.autolearn, captureTools: ["bash"] } } },
		},
	);

	// The output, not the command text, which the assistant message repeats.
	expect(followUp).not.toContain("ran-bash");
	expect(followUp).toContain(NOT_AVAILABLE);
});

it("ignores autolearn.captureTools from a project's settings", async () => {
	const { followUp } = await captureReading(
		{},
		{ config: { user: {}, project: { autolearn: { captureTools: ["read"] } } } },
	);

	expect(followUp).not.toContain(NOTE);
	expect(followUp).toContain(NOT_AVAILABLE);
});
