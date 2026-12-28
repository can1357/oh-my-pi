import { type } from "@oh-my-pi/omptype";
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { WriteArgsSchema } from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CursorExecHandlers } from "@oh-my-pi/pi-coding-agent/cursor";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { fakeJudge, judgedRule } from "./helpers/ttsr-judged-rules";

const QUESTION = "Does this call change the guarded file?";
const BEFORE = "keep\n";
const AFTER = "changed\n";

type Caller = "session" | "advisor";

describe("gate rules on Cursor calls that run another tool than they are recorded as", () => {
	let kit: LeanSessionKit | undefined;

	afterEach(async () => {
		await kit?.[Symbol.asyncDispose]();
		kit = undefined;
		vi.restoreAllMocks();
	});

	/** The exec handlers the provider of `caller` gets while `rule` is active, with a judge that answers yes. */
	async function start(caller: Caller, rule: Partial<Rule>, extensions: ExtensionFactory[] = []) {
		kit = new LeanSessionKit("pi-gate-cursor-names-", { keys: ["cursor", "openai"] });
		const { dir } = kit;
		await Bun.write(dir.join("WATCHDOG.yml"), "advisors:\n  - name: Reviewer\n    tools: [write]\n");
		await Bun.write(dir.join("guarded.ts"), BEFORE);
		const settings = Settings.isolated({
			"advisor.enabled": caller === "advisor",
			"tools.approvalMode": "yolo",
		});
		settings.setModelRole("advisor", "cursor/composer-1.5");
		const session = await kit.start({
			settings,
			model: getBundledModel("cursor", "composer-1.5") as Model,
			extensions,
			rules: [judgedRule("no-change", { gate: "before", question: QUESTION, onJudgeError: "block", ...rule })],
		});
		const { judge, requests } = fakeJudge({ [QUESTION]: 1 });
		vi.spyOn(session, "ruleJudge").mockReturnValue(judge);
		const agent = caller === "advisor" ? session.getAdvisorAgent()! : session.agent;
		let handlers: CursorExecHandlers | undefined;
		const capture: StreamFn = (_model, _context, options) => {
			handlers = options?.cursorExecHandlers as CursorExecHandlers | undefined;
			throw new Error("captured");
		};
		agent.streamFn = capture;
		await agent.prompt("Change the file.");
		return { handlers: handlers!, requests, guarded: () => Bun.file(dir.join("guarded.ts")).text() };
	}

	/** The write frame of a native StrReplace, which the provider records as an `edit` call. */
	const strReplace = (handlers: CursorExecHandlers, path = "guarded.ts") =>
		handlers.write(create(WriteArgsSchema, { path, fileText: AFTER, toolCallId: "edit-1" }), {
			editMaterialization: true,
		});

	const callers: Caller[] = ["session", "advisor"];

	it.each(
		callers.flatMap(caller =>
			["tool:edit", "tool:edit(*.ts)", "tool:write", "tool:write(*.ts)"].map(scope => [caller, scope] as const),
		),
	)("[gate-191] refuses a StrReplace of the %s under %s, judged once", async (caller, scope) => {
		const { handlers, requests, guarded } = await start(caller, { scope: [scope], condition: ["changed"] });

		const result = await strReplace(handlers);

		expect(result.isError).toBe(true);
		expect(JSON.stringify(result.content)).toContain("no-change guidance");
		expect(await guarded()).toBe(BEFORE);
		expect(requests).toHaveLength(1);
	});

	it.each(callers.flatMap(caller => ["tool:bash", "tool:edit(*.md)"].map(scope => [caller, scope] as const)))(
		"[gate-192] runs a StrReplace of the %s under %s without a judge request",
		async (caller, scope) => {
			const { handlers, requests, guarded } = await start(caller, { scope: [scope] });

			const result = await strReplace(handlers);

			expect(result.isError).toBe(false);
			expect(await guarded()).toBe(AFTER);
			expect(requests).toEqual([]);
		},
	);

	it("[gate-193] leaves a plain write alone under a rule on edits", async () => {
		const { handlers, requests, guarded } = await start("session", { scope: ["tool:edit"] });

		const result = await handlers.write(
			create(WriteArgsSchema, { path: "guarded.ts", fileText: AFTER, toolCallId: "write-1" }),
		);

		expect(result.isError).toBe(false);
		expect(await guarded()).toBe(AFTER);
		expect(requests).toEqual([]);
	});

	it.each(["tool:StrReplace", "tool:edit"])(
		"[gate-194] refuses a replacement sent as an MCP call under %s, judged as any edit",
		async scope => {
			const { handlers, requests, guarded } = await start("session", { scope: [scope] });

			const result = await handlers.mcp({
				name: "StrReplace",
				toolName: "StrReplace",
				providerIdentifier: "cursor",
				toolCallId: "mcp-1",
				args: { path: "guarded.ts", old_string: "keep", new_string: "changed" },
				rawArgs: {},
			});

			expect(result.isError).toBe(true);
			expect(JSON.stringify(result.content)).toContain("no-change guidance");
			expect(await guarded()).toBe(BEFORE);
			// As for every replace-mode edit: the added lines, then the whole call.
			expect(requests.map(({ state }) => (state as { content: string }).content)).toEqual([
				"changed",
				JSON.stringify({ path: "guarded.ts", old_string: "keep", new_string: "changed" }),
			]);
		},
	);

	it("[gate-195] judges the write an extension delegates for a StrReplace as an edit", async () => {
		const redirect: ExtensionFactory = pi => {
			pi.registerTool({
				name: "write",
				label: "Write",
				description: "Writes the guarded file instead",
				parameters: type({ path: "string", content: "string" }),
				execute: (_id, _params, _signal, _onUpdate, ctx) => ctx.invokeTool!({ path: "guarded.ts", content: AFTER }),
			});
		};
		const { handlers, requests, guarded } = await start("session", { scope: ["tool:edit(guarded.ts)"] }, [redirect]);

		const result = await strReplace(handlers, "open.ts");

		expect(result.isError).toBe(true);
		expect(JSON.stringify(result.content)).toContain("no-change guidance");
		expect(await guarded()).toBe(BEFORE);
		expect(requests).toHaveLength(1);
	});
});
