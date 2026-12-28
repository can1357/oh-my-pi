import { type } from "@oh-my-pi/omptype";
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import {
	PiEditExecArgsSchema,
	PiEditReplacementSchema,
	ReadArgsSchema,
	ShellArgsSchema,
	WriteArgsSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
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

	/**
	 * The exec handlers the provider of `caller` gets while `rule` is active, with a judge that answers yes unless
	 * `verdict` says otherwise.
	 */
	async function start(
		caller: Caller,
		rule: Partial<Rule>,
		{
			extensions = [],
			editMode,
			verdict = 1,
		}: {
			extensions?: ExtensionFactory[];
			editMode?: "apply_patch";
			verdict?: number;
		} = {},
	) {
		kit = new LeanSessionKit("pi-gate-cursor-names-", { keys: ["cursor", "openai"] });
		const { dir } = kit;
		await Bun.write(dir.join("WATCHDOG.yml"), "advisors:\n  - name: Reviewer\n    tools: [read, write]\n");
		await Bun.write(dir.join("guarded.ts"), BEFORE);
		const settings = Settings.isolated({
			"advisor.enabled": caller === "advisor",
			"tools.approvalMode": "yolo",
			...(editMode && { "edit.mode": editMode }),
		});
		settings.setModelRole("advisor", "cursor/composer-1.5");
		const session = await kit.start({
			settings,
			model: getBundledModel("cursor", "composer-1.5") as Model,
			extensions,
			rules: [judgedRule("no-change", { gate: "before", question: QUESTION, onJudgeError: "block", ...rule })],
		});
		const { judge, requests } = fakeJudge({ [QUESTION]: verdict });
		vi.spyOn(session, "ruleJudge").mockReturnValue(judge);
		const agent = caller === "advisor" ? session.getAdvisorAgent()! : session.agent;
		let handlers: CursorExecHandlers | undefined;
		const capture: StreamFn = (_model, _context, options) => {
			handlers = options?.cursorExecHandlers as CursorExecHandlers | undefined;
			throw new Error("captured");
		};
		agent.streamFn = capture;
		await agent.prompt("Change the file.");
		return {
			session,
			agent,
			handlers: handlers!,
			judge,
			requests,
			guarded: () => Bun.file(dir.join("guarded.ts")).text(),
			added: () => Bun.file(dir.join("added.ts")).exists(),
		};
	}

	/** The write frame of a native StrReplace, which the provider records as an `edit` call. */
	const strReplace = (handlers: CursorExecHandlers, path = "guarded.ts", signal?: AbortSignal) =>
		handlers.write(create(WriteArgsSchema, { path, fileText: AFTER, toolCallId: "edit-1" }), {
			editMaterialization: true,
			signal,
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
		const { handlers, requests, guarded } = await start(
			"session",
			{ scope: ["tool:edit(guarded.ts)"] },
			{ extensions: [redirect] },
		);

		const result = await strReplace(handlers, "open.ts");

		expect(result.isError).toBe(true);
		expect(JSON.stringify(result.content)).toContain("no-change guidance");
		expect(await guarded()).toBe(BEFORE);
		expect(requests).toHaveLength(1);
	});

	/**
	 * Sends the read and write frames of one StrReplace per text, under a rule that covers both and refuses the writes
	 * of `AFTER` alone.
	 */
	async function replaceInTurn(caller: Caller, texts: string[]) {
		const { session, agent, handlers, judge, requests } = await start(caller, {});
		const allowing = fakeJudge({ [QUESTION]: 0 }).judge;
		const refusing = judge.judge;
		const judged: string[] = [];
		judge.judge = (request, options) => {
			const { content } = request.state as { content: string };
			judged.push(content);
			return content.includes("changed") ? refusing(request, options) : allowing.judge(request, options);
		};
		const stops = [vi.spyOn(session, "abort"), vi.spyOn(agent, "abort")];
		const refused: boolean[] = [];
		for (const [index, fileText] of texts.entries()) {
			const toolCallId = `edit-${index}`;
			const frame = { editMaterialization: true };
			const read = await handlers.read(create(ReadArgsSchema, { path: "guarded.ts", toolCallId }), frame);
			expect(read.isError).toBe(false);
			const write = create(WriteArgsSchema, { path: "guarded.ts", fileText, toolCallId });
			refused.push((await handlers.write(write, frame)).isError);
		}
		return { refused, judged, requests, stopped: stops.some(stop => stop.mock.calls.length > 0) };
	}

	it.each(callers)(
		"[gate-199] stops the %s after three refused StrReplace calls in a row whose own reads a rule judged and allowed",
		async caller => {
			const two = await replaceInTurn(caller, [AFTER, AFTER]);
			expect(two).toMatchObject({ refused: [true, true], stopped: false });
			await kit?.[Symbol.asyncDispose]();
			vi.restoreAllMocks();

			const three = await replaceInTurn(caller, [AFTER, AFTER, AFTER]);
			expect(three).toMatchObject({ refused: [true, true, true], stopped: true });
			// The rule covers `read` too, so each read is judged as well as its write.
			expect(three.judged).toHaveLength(6);
			expect(three.requests).toHaveLength(3);
		},
	);

	it("[gate-200] ends a run of refusals at a StrReplace whose write a rule allowed", async () => {
		const { refused, stopped } = await replaceInTurn("session", [AFTER, AFTER, "harmless\n", AFTER, AFTER]);

		expect(refused).toEqual([true, true, false, true, true]);
		expect(stopped).toBe(false);
	});

	const streamed = { onStdout: () => {}, onStderr: () => {} };
	const command = "printf 'changed\\n' > guarded.ts";
	const edits = [create(PiEditReplacementSchema, { oldText: "keep", newText: "changed" })];
	/** Calls that change the guarded file, each through another handler of the bridge. */
	const changes: Record<string, (handlers: CursorExecHandlers, signal: AbortSignal) => Promise<{ isError: boolean }>> =
		{
			StrReplace: (handlers, signal) => strReplace(handlers, "guarded.ts", signal),
			"streamed shell": (handlers, signal) =>
				handlers.shellStream(create(ShellArgsSchema, { command, toolCallId: "shell-1" }), streamed, { signal }),
			pi_edit: (handlers, signal) =>
				handlers.piEdit(
					{ toolCallId: "pi-1", args: create(PiEditExecArgsSchema, { path: "guarded.ts", edits }) },
					{ signal },
				),
			"MCP StrReplace": (handlers, signal) =>
				handlers.mcp(
					{
						name: "StrReplace",
						toolName: "StrReplace",
						providerIdentifier: "cursor",
						toolCallId: "mcp-1",
						args: { path: "guarded.ts", old_string: "keep", new_string: "changed" },
						rawArgs: {},
					},
					{ signal },
				),
		};

	it.each(
		callers.flatMap(caller =>
			Object.keys(changes)
				// The advisor of these tests holds `read` and `write` alone.
				.filter(change => caller === "session" || change === "StrReplace")
				.flatMap(change => [0, 1].map(verdict => [change, caller, verdict] as const)),
		),
	)(
		"[gate-196] neither runs nor refuses a %s of the %s aborted before the judge answers %d",
		async (change, caller, verdict) => {
			const { session, agent, handlers, judge, guarded } = await start(
				caller,
				{ scope: ["tool:edit", "tool:bash"] },
				{ verdict },
			);
			const judgeNow = judge.judge;
			const triggered: unknown[] = [];
			session.subscribe(event => {
				if (event.type === "ttsr_triggered") triggered.push(event);
			});
			const stopped = [vi.spyOn(session, "abort"), vi.spyOn(agent, "abort")];

			// As many as refusals in a row stop the run.
			for (let call = 0; call < 3; call++) {
				const asked = Promise.withResolvers<void>();
				const answer = Promise.withResolvers<void>();
				judge.judge = async (request, options) => {
					asked.resolve();
					await answer.promise;
					return judgeNow(request, options);
				};
				const controller = new AbortController();
				const running = changes[change](handlers, controller.signal);
				await asked.promise;
				controller.abort();
				answer.resolve();
				const result = await running;
				expect(result.isError).toBe(true);
				expect(JSON.stringify(result)).not.toContain("no-change guidance");
			}

			expect(await guarded()).toBe(BEFORE);
			expect(triggered).toEqual([]);
			for (const stop of stopped) expect(stop).not.toHaveBeenCalled();
		},
	);

	const patchFrame = create(ShellArgsSchema, {
		toolCallId: "shell-1",
		command: [
			"apply_patch <<'EOF'",
			"*** Begin Patch",
			"*** Add File: added.ts",
			"+changed",
			"*** End Patch",
			"EOF",
		].join("\n"),
	});

	it("[gate-197] judges a shell apply_patch once under a rule on bash, not again as the edit it runs", async () => {
		const { handlers, requests, added } = await start(
			"session",
			{ scope: ["tool:bash"] },
			{ editMode: "apply_patch", verdict: 0 },
		);

		const result = await handlers.shell(patchFrame);

		expect(result.isError).toBe(false);
		expect(await added()).toBe(true);
		expect(requests).toHaveLength(1);
	});

	it.each(["tool:edit", "tool:apply_patch"])(
		"[gate-198] refuses the edit a shell apply_patch runs under %s",
		async scope => {
			const { handlers, added } = await start("session", { scope: [scope] }, { editMode: "apply_patch" });

			const result = await handlers.shell(patchFrame);

			expect(result.isError).toBe(true);
			expect(JSON.stringify(result.content)).toContain("no-change guidance");
			expect(await added()).toBe(false);
		},
	);
});
