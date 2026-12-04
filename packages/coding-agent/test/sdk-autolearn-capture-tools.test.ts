import { afterEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/sdk";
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

interface CaptureOptions {
	awaitNotice?: boolean;
	customTools?: CustomTool[];
	/** The capture's first tool call; defaults to reading `note.txt`. */
	call?: { name: string; args: Record<string, unknown> };
	/** Settings loaded from config files in the session's directory, instead of runtime overrides. */
	loadSettings?: (dir: string) => Promise<Settings>;
	/** Extra files to write in the session's directory. */
	files?: Record<string, string>;
	/** Tools to turn off after the session starts, as `/tools` does. */
	turnOff?: string[];
}

/** Runs one primary turn and its capture; the capture's first reply makes `call`. */
async function captureReading(
	overrides: Record<string, unknown>,
	{
		awaitNotice = false,
		customTools,
		call = { name: "read", args: { path: "note.txt" } },
		loadSettings,
		files = {},
		turnOff = [],
	}: CaptureOptions = {},
) {
	await using kit = new LeanSessionKit("@pi-autolearn-capture-tools-", {
		registry: (authStorage, modelsPath) => {
			fs.writeFileSync(modelsPath, Bun.YAML.stringify({ providers: { "capture-proxy": PROXY } }));
			return new ModelRegistry(authStorage, modelsPath);
		},
	});
	fs.writeFileSync(kit.dir.join("note.txt"), NOTE);
	for (const [name, text] of Object.entries(files)) fs.writeFileSync(kit.dir.join(name), text);
	const captureBodies: string[] = [];
	let primaryBody = "";
	const done = Promise.withResolvers<void>();
	const toolCall = {
		tool_calls: [
			{
				index: 0,
				id: "call_1",
				type: "function",
				function: { name: call.name, arguments: JSON.stringify(call.args) },
			},
		],
	};
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch((_input, init) => {
			const body = String(init?.body ?? "");
			if (!body.includes(CAPTURE_MARKER)) {
				if (!primaryBody && body.includes('"hello"')) primaryBody = body;
				return sse({ content: "ok" }, "stop");
			}
			captureBodies.push(body);
			if (captureBodies.length === 1) return sse(toolCall, "tool_calls");
			done.resolve();
			return sse({ content: "Nothing to keep." }, "stop");
		}),
	);
	const session = await kit.start({
		settings: loadSettings
			? await loadSettings(kit.dir.path())
			: Settings.isolated({ ...CAPTURE_SETTINGS, ...overrides }),
		model: kit.modelRegistry.find("capture-proxy", "flash"),
		...(customTools ? { customTools } : {}),
	});
	if (turnOff.length > 0) {
		await session.setActiveToolsByName(session.getActiveToolNames().filter(name => !turnOff.includes(name)));
	}
	const notice = Promise.withResolvers<string>();
	session.subscribe(event => {
		if (event.type === "notice" && event.source === "auto-learn") notice.resolve(event.message);
	});
	await session.sendUserMessage("hello");
	await done.promise;
	// The kit disposes the session on return, so a notice must arrive before that.
	const names = (body: string): string[] =>
		(JSON.parse(body).tools ?? []).map((tool: { function: { name: string } }) => tool.function.name);
	return {
		followUp: captureBodies[1] ?? "",
		notice: awaitNotice ? await notice.promise : undefined,
		primaryTools: names(primaryBody),
		captureTools: names(captureBodies[0] ?? "{}"),
	};
}

it("lets the capture read a file when autolearn.captureTools lists read, and reports the read", async () => {
	const { followUp, notice } = await captureReading({ "autolearn.captureTools": ["read"] }, { awaitNotice: true });

	expect(followUp).toContain(NOTE);
	expect(notice).toBe("Ran read.");
});

it.each([
	{ name: "the setting is empty", overrides: {}, refusal: "not available during an auto-learn capture turn" },
	{
		name: "the approval policy would ask",
		overrides: { "autolearn.captureTools": ["read"], "tools.approval": { read: "prompt" } },
		refusal: "needs approval",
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
	expect(followUp).toContain("not available during an auto-learn capture turn");
});

it("reads nothing while restricted folders are configured, even a file outside them", async () => {
	const { followUp } = await captureReading({
		"autolearn.captureTools": ["read"],
		"tools.restrictedFolders": ["restricted"],
	});

	expect(followUp).not.toContain(NOTE);
	expect(followUp).toContain("not available during an auto-learn capture turn");
});

it("keeps the primary's tool list when a listed read tool is not a top-level tool, and leaves it out", async () => {
	// An enabled `ast_grep` is mounted as a bash tool command by default, not shown at the top level.
	const { primaryTools, captureTools } = await captureReading({
		"astGrep.enabled": true,
		"autolearn.captureTools": ["ast_grep"],
	});

	expect(primaryTools).not.toContain("ast_grep");
	expect(captureTools).toEqual(primaryTools);
});

it("runs a top-level ast_grep in the capture and reports it", async () => {
	const { followUp, notice } = await captureReading(
		{ "astGrep.enabled": true, "tools.commands": false, "autolearn.captureTools": ["ast_grep"] },
		{
			awaitNotice: true,
			files: { "marker.ts": "const marker = 41;\n" },
			call: { name: "ast_grep", args: { pat: "const marker = $V", path: "marker.ts" } },
		},
	);

	expect(followUp).toContain("const marker = 41");
	expect(notice).toBe("Ran ast_grep.");
});

it("does not run a tool the user turned off, even when the setting lists it", async () => {
	const { followUp } = await captureReading({ "autolearn.captureTools": ["read"] }, { turnOff: ["read"] });

	expect(followUp).not.toContain(NOTE);
});

it("drops a non-read tool that a config file lists", async () => {
	const { followUp } = await captureReading(
		{},
		{
			call: { name: "bash", args: { command: "printf 'ran-%s' bash" } },
			loadSettings: async dir => {
				const agentDir = path.join(dir, "agent");
				fs.mkdirSync(agentDir, { recursive: true });
				fs.writeFileSync(
					path.join(agentDir, "config.yml"),
					Bun.YAML.stringify({
						compaction: { enabled: false },
						autolearn: { enabled: true, autoContinue: true, minToolCalls: 0, captureTools: ["bash"] },
					}),
				);
				return Settings.loadReadOnly({ cwd: dir, agentDir });
			},
		},
	);

	// The output, not the command text, which the assistant message repeats.
	expect(followUp).not.toContain("ran-bash");
	expect(followUp).toContain("not available during an auto-learn capture turn");
});

it("ignores autolearn.captureTools from a project's settings", async () => {
	const { followUp } = await captureReading(
		{},
		{
			loadSettings: async dir => {
				const agentDir = path.join(dir, "agent");
				fs.mkdirSync(agentDir, { recursive: true });
				fs.mkdirSync(path.join(dir, ".omp"), { recursive: true });
				fs.writeFileSync(
					path.join(agentDir, "config.yml"),
					Bun.YAML.stringify({
						compaction: { enabled: false },
						autolearn: { enabled: true, autoContinue: true, minToolCalls: 0 },
					}),
				);
				fs.writeFileSync(
					path.join(dir, ".omp", "config.yml"),
					Bun.YAML.stringify({ autolearn: { captureTools: ["read"] } }),
				);
				return Settings.loadReadOnly({ cwd: dir, agentDir });
			},
		},
	);

	expect(followUp).not.toContain(NOTE);
	expect(followUp).toContain("not available during an auto-learn capture turn");
});
