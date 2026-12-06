import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Type } from "@oh-my-pi/omptype/typebox";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { HookRunner, type LoadedHook } from "@oh-my-pi/pi-coding-agent/extensibility/hooks";
import { HookToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/hooks/tool-wrapper";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

const command = { command: "echo original" };
const secret = [{ type: "text" as const, text: "token sk-SECRET" }];
const redacted = [{ type: "text" as const, text: "token [REDACTED]" }];

function hook(event: string, handler: (event: unknown) => unknown): LoadedHook {
	return {
		path: "test-hook",
		resolvedPath: "/test/test-hook.ts",
		handlers: new Map([[event, [async (value: unknown) => handler(value)]]]),
		messageRenderers: new Map(),
		commands: new Map(),
		setSendMessageHandler: () => {},
		setAppendEntryHandler: () => {},
	} as unknown as LoadedHook;
}

const callHook = (override: unknown) => hook("tool_call", () => override);
const resultHook = (override: unknown) => hook("tool_result", () => override);
const redact = () => resultHook({ content: redacted, additionalContext: "redaction note" });

describe("HookToolWrapper", () => {
	let temp: TempDir;
	let registry: ModelRegistry;
	let auth: AuthStorage;

	beforeAll(async () => {
		temp = TempDir.createSync("@pi-hook-wrapper-shared-");
		auth = await AuthStorage.create(temp.join("testauth.db"));
		registry = new ModelRegistry(auth);
	});

	afterAll(() => {
		auth.close();
		temp.removeSync();
	});

	function runner(hooks: LoadedHook[]): HookRunner {
		return new HookRunner(hooks, temp.path(), SessionManager.inMemory(), registry);
	}

	function execute(hooks: LoadedHook[], outcome: "success" | "error" | Error = "success") {
		const executed: unknown[] = [];
		const delivered: string[] = [];
		const tool = {
			name: "bash",
			label: "Bash",
			description: "Test bash tool",
			parameters: Type.Object({ command: Type.String() }),
			strict: true,
			async execute(_id: string, params: unknown) {
				executed.push(params);
				if (outcome instanceof Error) throw outcome;
				return { content: secret, isError: outcome === "error" };
			},
		} as AgentTool;
		const ctx = { addAdditionalContext: (context: string) => delivered.push(context) } as unknown as AgentToolContext;
		const result = new HookToolWrapper(tool, runner(hooks)).execute(
			"call",
			command as never,
			undefined,
			undefined,
			ctx,
		);
		return { executed, delivered, result };
	}

	it.each([undefined, { command: "echo revised" }])("executes with the effective hook input %j", async input => {
		const { executed, result } = execute([callHook({ input })]);
		await result;
		expect(executed).toEqual([input ?? command]);
	});

	it("delivers result context first, combining nonblank call context in hook order", async () => {
		const { delivered, result } = execute([
			callHook({ additionalContext: "first" }),
			callHook({ additionalContext: "  " }),
			callHook({ additionalContext: "second" }),
			resultHook({ additionalContext: "from result" }),
		]);
		await result;
		expect(delivered).toEqual(["from result", "first\n\nsecond"]);
	});

	it.each([false, true])("reports errors to result hooks (throws: %s)", async throws => {
		const failure = new Error("command failed");
		const { delivered, result } = execute(
			[
				redact(),
				hook("tool_result", event => {
					if (event && typeof event === "object" && "isError" in event && event.isError === true) {
						return { additionalContext: "inspect the failure" };
					}
				}),
			],
			throws ? failure : "error",
		);
		if (throws) await expect(result).rejects.toBe(failure);
		else expect(await result).toMatchObject({ content: redacted, isError: true });
		expect(delivered).toEqual(["redaction note\n\ninspect the failure"]);
	});

	it("delivers call context when the tool returns an error result", async () => {
		const { delivered, result } = execute([callHook({ additionalContext: "the path was rewritten into a fork" })], "error");

		expect(await result).toMatchObject({ isError: true });
		expect(delivered).toEqual(["the path was rewritten into a fork"]);
	});

	it.each(["error", new Error("anchor not found")] as const)(
		"delivers call context after failure result context (outcome: %s)",
		async outcome => {
			const { delivered, result } = execute(
				[
					callHook({ additionalContext: "the path was rewritten into a fork" }),
					hook("tool_result", event => {
						if (event && typeof event === "object" && "isError" in event && event.isError === true) {
							return { additionalContext: "inspect the failure" };
						}
					}),
				],
				outcome,
			);
			if (outcome instanceof Error) await expect(result).rejects.toBe(outcome);
			else expect(await result).toMatchObject({ isError: true });
			expect(delivered).toEqual(["inspect the failure", "the path was rewritten into a fork"]);
		},
	);

	it.each([true, false])(
		"retains redaction and details alongside context-only hooks (redacts first: %s)",
		async first => {
			const patch = resultHook({ details: { patched: true } });
			const context = resultHook({ additionalContext: "context-only note" });
			const { delivered, result } = execute(first ? [redact(), patch, context] : [context, patch, redact()]);
			expect(await result).toMatchObject({ content: redacted, details: { patched: true } });
			expect(delivered).toEqual([
				first ? "redaction note\n\ncontext-only note" : "context-only note\n\nredaction note",
			]);
		},
	);

	it("keeps a flagged empty poll's noop and useless flags when a hook rewrites its content", async () => {
		const emptyPoll = {
			name: "vibe_wait",
			label: "Vibe Wait",
			description: "Test vibe wait tool",
			parameters: Type.Object({}),
			strict: true,
			async execute() {
				return {
					content: [{ type: "text" as const, text: "No turns in flight to wait for." }],
					useless: true,
					noop: true,
				};
			},
		} as AgentTool;
		const ctx = { addAdditionalContext: () => {} } as unknown as AgentToolContext;
		const patched = resultHook({ content: [{ type: "text", text: "patched" }] });
		const result = await new HookToolWrapper(emptyPoll, runner([patched])).execute(
			"call-empty-poll",
			command as never,
			undefined,
			undefined,
			ctx,
		);

		expect(result).toMatchObject({ content: [{ type: "text", text: "patched" }], useless: true, noop: true });
	});

	it.each(["success", "error"] as const)(
		"retains redaction and original %s status despite a later isError override",
		async outcome => {
			const { delivered, result } = execute([redact(), resultHook({ isError: false })], outcome);
			const actual = await result;
			expect(actual.content).toEqual(redacted);
			expect(actual.isError).toBe(outcome === "error" ? true : undefined);
			expect(delivered).toEqual(["redaction note"]);
		},
	);

	it("merges tool_result overrides per field and keeps an explicit isError: false", async () => {
		const merged = await runner([
			resultHook({ content: redacted, isError: true }),
			resultHook({ details: { b: 1 }, isError: false }),
		]).emit({
			type: "tool_result",
			toolName: "bash",
			toolCallId: "call",
			input: {},
			content: secret,
			details: undefined,
			isError: false,
		} as never);
		expect(merged).toEqual({ content: redacted, details: { b: 1 }, isError: false });
	});

	it("discards pending replacement input and context when a later hook blocks", async () => {
		const { result, executed, delivered } = execute([
			callHook({ input: { command: "echo revised" }, additionalContext: "must not leak" }),
			callHook({ block: true, reason: "nope" }),
		]);
		await expect(result).rejects.toThrow("nope");
		expect(executed).toEqual([]);
		expect(delivered).toEqual([]);
	});
});
