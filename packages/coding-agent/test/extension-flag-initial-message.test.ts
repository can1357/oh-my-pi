import { describe, expect, it } from "bun:test";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { applyExtensionFlags, type ExtensionFlagSink } from "@oh-my-pi/pi-coding-agent/cli/extension-flags";
import { buildInitialMessage } from "@oh-my-pi/pi-coding-agent/cli/initial-message";
import { aggregateExtensionFlags } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/flags";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { normalizeContinueSessionArgs } from "@oh-my-pi/pi-coding-agent/main";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";

type Flags = Record<string, "boolean" | "string">;

function flagMap(flags: Flags) {
	return new Map(Object.entries(flags).map(([name, type]) => [name, { type }] as const));
}

function runner(flags: Flags) {
	const values = new Map<string, boolean | string>();
	const sink: ExtensionFlagSink = {
		getFlags: () => flagMap(flags),
		setFlagValue: (name, value) => {
			values.set(name, value);
		},
	};
	return { sink, values };
}

const FLAGS = { "spawn-peer": "string", headless: "boolean", plan: "boolean" } satisfies Flags;
const extFlags = flagMap(FLAGS);
const sessionId = "019ea530-ffff-7000-8000-000000000000";

function reparse(raw: string[]) {
	const parsed = applyExtensionFlags(runner(FLAGS).sink, raw);
	if (!parsed) throw new Error("Expected extension-aware parse");
	normalizeContinueSessionArgs(parsed, raw);
	return parsed;
}

describe("extension flags vs initial message", () => {
	it.each([
		{ argv: ["--headless"], name: "headless", value: true },
		{ argv: ["--headless=true"], name: "headless", value: true },
		{ argv: ["--plan"], name: "plan", value: true },
		{ argv: ["--spawn-peer", "reviewer"], name: "spawn-peer", value: "reviewer" },
	])("consumes $argv without swallowing the prompt", ({ argv, name, value }) => {
		const parsed = parseArgs([...argv, "review the diff"], extFlags);
		expect(parsed.unknownFlags.get(name)).toBe(value);
		expect(parsed.plan).toBeUndefined();
		expect(buildInitialMessage({ parsed, stdinContent: "diff-context" }).initialMessage).toBe(
			"diff-context\nreview the diff",
		);
	});

	it.each([
		{ argv: ["--spawn-peer", "--print"], mode: { print: true }, messages: ["hello"] },
		{ argv: ["--spawn-peer=--print"], value: "--print", messages: ["hello"] },
		{ argv: ["--spawn-peer", "--", "--model", "opus"], messages: ["--model", "opus", "hello"] },
		{ argv: ["--spawn-peer=--", "--model", "opus"], value: "--", mode: { model: "opus" }, messages: ["hello"] },
	])("honors flag-looking values only in equals form for $argv", ({ argv, value, mode, messages }) => {
		const parsed = parseArgs([...argv, "hello"], extFlags);
		expect(parsed.unknownFlags.get("spawn-peer")).toBe(value);
		expect(parsed.print).toBe(mode?.print);
		expect(parsed.model).toBe(mode?.model);
		expect<readonly string[]>(parsed.messages).toEqual(messages);
	});

	it("consumes the value of built-in boolean flags in equals form", () => {
		expect(parseArgs(["--no-tools=true", "hello"])).toMatchObject({ noTools: true, messages: ["hello"] });
	});

	it.each([{ args: [] }, { args: ["--spawn-peer", "reviewer", "do next"] }])(
		"removes the continued session id before building the prompt ($args)",
		({ args }) => {
			const parsed = reparse(["--continue", sessionId, ...args]);
			expect(parsed.resume).toBe(sessionId);
			expect(parsed.continue).toBe(false);
			expect(parsed.messages).toEqual(args.slice(-1));
			if (!args.length) expect(buildInitialMessage({ parsed }).initialMessage).toBeUndefined();
		},
	);

	it("distinguishes a continued session ID from an extension flag value in both parses", () => {
		const valueArgs = ["--continue", "--spawn-peer", sessionId];
		const startup = parseArgs(valueArgs);
		normalizeContinueSessionArgs(startup);
		expect(startup.continue).toBe(true);
		expect(startup.resume).toBeUndefined();
		expect(startup.messages).toEqual([sessionId]);
		const extension = reparse(valueArgs);
		expect(extension.continue).toBe(true);
		expect(extension.resume).toBeUndefined();
		expect(extension.messages).toEqual([]);

		const resumeArgs = ["--continue", sessionId, "--spawn-peer", "reviewer"];
		const resumed = parseArgs(resumeArgs);
		normalizeContinueSessionArgs(resumed, resumeArgs);
		expect(resumed).toMatchObject({ continue: false, resume: sessionId, messages: ["reviewer"] });
	});

	it("preserves argv across two parses of --option=value (PR #1503 review)", () => {
		const argv = ["--model=sonnet", "--spawn-peer", "reviewer", "review the diff"];
		const snapshot = [...argv];
		parseArgs(argv);
		expect(argv).toEqual(snapshot);
		const parsed = parseArgs(argv, extFlags);
		expect(parsed).toMatchObject({ model: "sonnet", messages: ["review the diff"] });
		expect(parsed.unknownFlags.get("spawn-peer")).toBe("reviewer");
		expect(argv).toEqual(snapshot);
	});
});

describe("extension flag dispatch", () => {
	it("distinguishes an empty registry from no runner", () => {
		const argv = ["--whatever", "task"];
		expect(applyExtensionFlags(undefined, argv)).toBeNull();
		expect(applyExtensionFlags(runner({}).sink, argv)?.unrecognizedFlags).toEqual(["--whatever"]);
	});

	it.each([
		{ name: "spawn-peer", type: "string", argv: ["--spawn-peer=reviewer"], value: "reviewer" },
		{ name: "resume", type: "boolean", argv: ["--no-session", "--resume"], value: true },
		{ name: "continue", type: "boolean", argv: ["--no-session", "--continue"], value: true },
		{ name: "model", type: "string", argv: ["--model", "haiku"], value: "haiku" },
		{ name: "plan", type: "boolean", argv: [], value: undefined },
	] as const)("applies only the passed extension's $name flag", ({ name, type, argv, value }) => {
		const { sink, values } = runner({ [name]: type });
		const parsed = applyExtensionFlags(sink, [...argv, "task"]);
		expect(values.get(name)).toBe(value);
		expect(parsed?.[name === "spawn-peer" ? "model" : name]).toBeUndefined();
		expect(parsed?.messages).toEqual(["task"]);
		if (argv[0] === "--no-session") expect(parsed?.noSession).toBe(true);
	});

	it("stops dispatch at the end-of-options marker", () => {
		const { sink, values } = runner({ foo: "boolean" });
		const parsed = applyExtensionFlags(sink, ["--", "--foo", "bar"]);
		expect(values.size).toBe(0);
		expect(parsed?.messages).toEqual(["--foo", "bar"]);
	});

	it("registers built-in names and resolves @-prefixed values before creating a session", async () => {
		const runtime = new ExtensionRuntime();
		const ext = await loadExtensionFromFactory(
			api => {
				api.registerFlag("plan", { type: "boolean", default: false });
				api.registerFlag("spawn-peer", { type: "string" });
			},
			process.cwd(),
			new EventBus(),
			runtime,
		);
		const sink: ExtensionFlagSink = {
			getFlags: () => aggregateExtensionFlags([ext]),
			setFlagValue: (name, value) => {
				runtime.flagValues.set(name, value);
			},
		};
		const parsed = applyExtensionFlags(sink, ["--plan", "--spawn-peer", "@notes.md", "hello"]);
		expect(runtime.flagValues.get("plan")).toBe(true);
		expect(runtime.flagValues.get("spawn-peer")).toBe("@notes.md");
		expect(parsed?.fileArgs).toEqual([]);
		expect(parsed?.messages).toEqual(["hello"]);
	});
});
