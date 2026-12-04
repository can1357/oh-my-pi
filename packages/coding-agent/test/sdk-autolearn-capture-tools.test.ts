import { afterEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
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

const readCall = {
	tool_calls: [
		{ index: 0, id: "call_read", type: "function", function: { name: "read", arguments: '{"path":"note.txt"}' } },
	],
};

/** Runs one primary turn and its capture; the capture's first reply reads `note.txt`. */
async function captureReading(
	overrides: Record<string, unknown>,
	{ awaitNotice = false, customTools }: { awaitNotice?: boolean; customTools?: CustomTool[] } = {},
) {
	await using kit = new LeanSessionKit("@pi-autolearn-capture-tools-", {
		registry: (authStorage, modelsPath) => {
			fs.writeFileSync(modelsPath, Bun.YAML.stringify({ providers: { "capture-proxy": PROXY } }));
			return new ModelRegistry(authStorage, modelsPath);
		},
	});
	fs.writeFileSync(kit.dir.join("note.txt"), NOTE);
	const captureBodies: string[] = [];
	let primaryBody = "";
	const done = Promise.withResolvers<void>();
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch((_input, init) => {
			const body = String(init?.body ?? "");
			if (!body.includes(CAPTURE_MARKER)) {
				if (!primaryBody && body.includes('"hello"')) primaryBody = body;
				return sse({ content: "ok" }, "stop");
			}
			captureBodies.push(body);
			if (captureBodies.length === 1) return sse(readCall, "tool_calls");
			done.resolve();
			return sse({ content: "Nothing to keep." }, "stop");
		}),
	);
	const session = await kit.start({
		settings: Settings.isolated({
			"compaction.enabled": false,
			"autolearn.enabled": true,
			"autolearn.autoContinue": true,
			"autolearn.minToolCalls": 0,
			...overrides,
		}),
		model: kit.modelRegistry.find("capture-proxy", "flash"),
		...(customTools ? { customTools } : {}),
	});
	const notice = Promise.withResolvers<string>();
	session.subscribe(event => {
		if (event.type === "notice" && event.source === "auto-learn") notice.resolve(event.message);
	});
	await session.sendUserMessage("hello");
	await done.promise;
	// The kit disposes the session on return, so a notice must arrive before that.
	const toolNames = (body: string): string[] =>
		(JSON.parse(body).tools ?? []).map((tool: { function: { name: string } }) => tool.function.name);
	return {
		followUp: captureBodies[1] ?? "",
		notice: awaitNotice ? await notice.promise : undefined,
		primaryTools: toolNames(primaryBody),
		captureTools: toolNames(captureBodies[0] ?? "{}"),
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
