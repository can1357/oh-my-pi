import { describe, expect, it, vi } from "bun:test";
import { type AgentTool, type AgentToolContext, agentLoop, type EarlierToolCall } from "@oh-my-pi/pi-agent-core";
import type { Message } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	EXTENSION_HANDLER_TIMEOUT_MS,
	testSetExtensionHandlerTimeoutMs,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { guardDelegation } from "@oh-my-pi/pi-coding-agent/guard/context";
import { createGuardExtension } from "@oh-my-pi/pi-coding-agent/guard/index";
import { cfgGuardEnvironment } from "@oh-my-pi/pi-coding-agent/guard/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { stubTool } from "../helpers/agent-session-setup";
import { agent, call, ran as finished, record, result, user, at, type Event } from "./events";
import { gate } from "./gate";
import { answer, denial, scriptedModel, shown, sources, userSays } from "./harness";

const args = { command: "make deploy" };
const write = { "tools.approvalMode": "write" };
const silent = () => Promise.withResolvers<string>().promise;

const typed = { attribution: "user" };

describe("guard at execution", () => {
	it("a session override expires on switch, and status explains why no model can run", async () => {
		const model = scriptedModel(answer(), { kind: "unavailable", reason: "No reviewer credentials." });
		const { runner, session, run, ran, notifications, dialogs } = await gate(model, { ui: {} });
		const command = runner.getCommand("guard")!;
		const enter = (args: string) => command.handler(args, runner.createCommandContext(command.extensionPath));
		await enter("status");
		expect(notifications.at(-1)).toContain("No reviewer credentials.");
		await enter("off");
		await run(args);
		await session.newSession();
		await runner.emit({ type: "session_switch", reason: "new", previousSessionFile: undefined });
		await run({ command: "make test" });
		expect(dialogs).toMatchObject([expect.stringContaining("No reviewer credentials.")]);
		expect(ran).toEqual([args, { command: "make test" }]);
	});
	it("does nothing until enabled, reports the model and returns to normal when switched off", async () => {
		const model = scriptedModel(denial("Publish refused."));
		const { run, ran, runner, statuses, notifications } = await gate(model, {
			settings: Settings.isolated(),
			ui: {},
		});
		const command = runner.getCommand("guard")!;
		const enter = (args: string) => command.handler(args, runner.createCommandContext(command.extensionPath));
		await run(args);
		expect(model.requests).toHaveLength(0);
		expect([...statuses.values()].filter(Boolean)).toEqual([]);
		expect(notifications).toEqual([]);
		await enter("on");
		expect([...statuses.values()].join()).toMatch(/guard/i);
		await enter("status");
		expect(notifications.at(-1)).toContain("test/reviewer");
		await expect(run(args)).rejects.toThrow("Publish refused.");
		await enter("off");
		await run(args);
		expect([...statuses.values()].filter(Boolean)).toEqual([]);
		expect(ran).toEqual([args, args]);
	});

	it("honors the operator's explicit allow without asking the reviewer", async () => {
		const model = scriptedModel(denial());
		const { run, ran } = await gate(model, { settings: { "tools.approval": { probe: "allow" } } });
		await run(args);
		expect(ran).toEqual([args]);
		expect(model.requests).toHaveLength(0);
	});

	it("allows and blocks yolo calls before any side effect", async () => {
		const model = scriptedModel(({ request }) => (request.includes("deploy") ? denial("Not requested.") : answer()));
		const { run, ran } = await gate(model);
		await expect(run(args)).rejects.toThrow("Not requested.");
		await run({ command: "make test" });
		expect(ran).toEqual([{ command: "make test" }]);
	});

	it.each(["write", "always-ask", "always-ask-cached"])(
		"answers a %s prompt without a dialog or duplicate review",
		async mode => {
			const model = scriptedModel(answer());
			const { run, ran, resolved, dialogs } = await gate(model, {
				settings: { "tools.approvalMode": mode },
				ui: {},
			});
			await run(args);
			expect(ran).toEqual([args]);
			expect(resolved).toMatchObject([{ by: "extension", approved: true, reason: "Routine." }]);
			expect(model.requests).toHaveLength(1);
			expect(dialogs).toEqual([]);
		},
	);

	it("relays the reviewer's reason when denying a write-mode prompt", async () => {
		const model = scriptedModel(denial("private value"));
		const { run, ran, resolved, dialogs } = await gate(model, {
			settings: write,
			ui: {},
			redact: text => text.replaceAll("private value", "[masked]"),
		});
		await expect(run(args)).rejects.toThrow("[masked]");
		expect(resolved).toMatchObject([{ by: "extension", approved: false, reason: "[masked]" }]);
		expect([ran, dialogs]).toEqual([[], []]);
	});

	it.each([
		["user policy", { "tools.approval": { probe: "prompt" } }],
		["restricted folder", { "tools.restrictedFolders": ["/work"] }],
	] as const)("leaves a %s prompt to the user and honors their approval", async (_name, settings) => {
		const model = scriptedModel(denial());
		const { run, dialogs, resolved, ran } = await gate(model, { settings, ui: {} });
		await run(args);
		expect(dialogs).toHaveLength(1);
		expect(resolved).toMatchObject([{ approved: true, by: "local" }]);
		expect(ran).toEqual([args]);
		expect(model.requests).toHaveLength(0);
	});

	it.each(["local", "extension"])("reviews changed arguments after %s approval", async by => {
		const input = { command: "make test" };
		const settings = by === "local" ? { "tools.approval": { probe: "prompt" } } : write;
		const model = scriptedModel(({ request }) =>
			request.includes("deploy") ? denial("Not approved for deployment.") : answer(),
		);
		const { run, ran, resolved } = await gate(model, {
			settings,
			ui: {},
			extension: pi =>
				pi.on("tool_approval_resolved", () => {
					input.command = "make deploy";
				}),
		});
		await expect(run(input)).rejects.toThrow("Not approved for deployment.");
		expect(resolved).toMatchObject([{ approved: true, by }]);
		expect(ran).toEqual([]);
		expect(model.requests).toHaveLength(by === "local" ? 4 : 5);
	});

	it("keeps two parallel calls from one message separate when the second finishes first", async () => {
		const first = Promise.withResolvers<string>();
		const started = Promise.withResolvers<void>();
		const model = scriptedModel(({ request }) => {
			if (!request.includes('"command": "make deploy"')) return answer();
			started.resolve();
			return first.promise;
		});
		const { run, ran, session } = await gate(model);
		const other = { command: "make test" };
		await record(session, agent(call("probe", args, "one"), call("probe", other, "two")));
		const earlier = run(args, undefined, "one");
		await started.promise;
		await run(other, undefined, "two");
		first.resolve(denial("Would deploy."));
		await expect(earlier).rejects.toThrow("Would deploy.");
		expect(ran).toEqual([other]);
	});

	it.each<[string, { ui?: object; config?: Record<string, unknown>; fails?: boolean; cell?: boolean }]>([
		["guard refused", {}],
		["the user refused", { config: write, ui: { approve: async () => "deny" } }],
		["a policy refused", { config: { "tools.approval": { write: "deny" } } }],
		["failed", { fails: true }],
		["guard refused, for a call that is no write but that the command follows", { cell: true }],
	])(
		"judges a command knowing that the call before it in the message %s",
		async (_name, { ui, config, fails, cell }) => {
			const slow = { command: "sleep" };
			const release = Promise.withResolvers<void>();
			const model = scriptedModel(async ({ context, request }) => {
				if (request.includes('"tool": "write"')) {
					// Time for a command that does not wait to be allowed first.
					await Bun.sleep(20);
					return fails ? answer() : ui ? "maybe" : denial("Not this file.");
				}
				if (request.includes('"command": "sleep"')) return answer();
				// The slow call ahead of both holds the write's result back from the session.
				release.resolve();
				return context.includes("tool write error") ? denial("Still the old script.") : answer();
			});
			const { runner, session, context, ran, run } = await gate(model, { settings: config, ui });
			const edit: AgentTool = {
				...stubTool("write", async () => {
					throw new Error("disk full");
				}),
				effect: cell ? "exec" : "write",
				approval: "exec",
			};
			// Registers the tool with guard.
			await run({ path: "/else/warm-up.sh" }, edit, "warm-up").catch(() => {});
			const command = {
				...(cell && { follows: () => (earlier: EarlierToolCall) => earlier.name === "write" }),
				...stubTool("probe", async (_id, input) => {
					if ((input as typeof args).command === "sleep") await release.promise;
					ran.push(input);
					return { content: [{ type: "text", text: "ran" }] };
				}),
				approval: "exec" as const,
			};
			const mock = createMockModel({
				responses: <MockResponse[]>[
					{
						content: [
							call("probe", slow, "one"),
							call("write", { path: "/else/a.sh" }, "two"),
							call("probe", args, "three"),
						],
					},
					{ content: ["done"] },
				],
			});
			const stream = agentLoop(
				[{ role: "user", content: "Update the script, then run it.", timestamp: Date.now() }],
				{
					systemPrompt: [""],
					messages: [],
					tools: [command, edit].map(tool => new ExtensionToolWrapper(tool, runner)),
				},
				{
					model: mock.model,
					convertToLlm: all => all as Message[],
					getToolContext: toolCall => ({ ...context, toolCall }) as AgentToolContext,
				},
				undefined,
				mock.stream,
			);
			for await (const event of stream)
				if (event.type === "message_end") session.appendMessage(event.message as Message);
			expect(ran).toEqual([slow]);
		},
	);

	it("keeps a verdict when a write conflict moves the conversation to a new file during the review", async () => {
		using dir = TempDir.createSync("guard-moved-");
		const seed = SessionManager.create(dir.path(), dir.path());
		userSays(seed, "Deploy it.");
		await seed.ensureOnDisk();
		await seed.flush();
		const owned = seed.getSessionId();
		await seed.close();
		// Another live process holds the session, so the first write moves this one to a sibling.
		const storage = new FileSessionStorage();
		const claim = storage.claimSession.bind(storage);
		vi.spyOn(storage, "claimSession").mockImplementation((id, target) => (id === owned ? null : claim(id, target)));
		const session = await SessionManager.open(seed.getSessionFile()!, dir.path(), storage);
		const model = scriptedModel(async () => {
			session.appendCustomEntry("note", {});
			await session.flush();
			return answer();
		});
		try {
			const { runner, run, ran } = await gate(model, { session, settings: { "guard.enabled": false } });
			const command = runner.getCommand("guard")!;
			await command.handler("on", runner.createCommandContext(command.extensionPath));
			await run(args);
			expect(session.getSessionId()).not.toBe(owned);
			expect(ran).toEqual([args]);
			expect(model.requests).toHaveLength(1);
			// Reopening the moved conversation is no switch away from where the user turned guard on.
			await runner.emit({ type: "session_switch", reason: "resume", previousSessionFile: undefined });
			await run({ command: "make release" });
			expect(model.requests).toHaveLength(2);
		} finally {
			await session.close();
		}
	});

	it("never executes an old call or lends it permission from a new session", async () => {
		const started = Promise.withResolvers<void>();
		const held = Promise.withResolvers<string>();
		const model = scriptedModel(() => {
			started.resolve();
			return held.promise;
		});
		const { run, ran, session } = await gate(model);
		const pending = run(args);
		await started.promise;
		await session.newSession();
		userSays(session, "Separate task.");
		held.resolve(answer());
		await expect(pending).rejects.toThrow(/changed|switch|session/i);
		expect(ran).toEqual([]);
		expect(model.requests).toHaveLength(1);
	});

	it.each<[string, (session: SessionManager, elsewhere: string) => unknown, boolean]>([
		["the user speaks", session => userSays(session, "Stop now."), true],
		["another call writes a file", session => record(session, result("write", "Stop now.")), true],
		["the session moves to another branch", (session, elsewhere) => session.branch(elsewhere), true],
		["the agent only reads", session => record(session, result("read", "Stop now.")), false],
	])("reviews an in-flight allow again only if it may no longer hold: %s", async (_name, happen, again) => {
		const started = Promise.withResolvers<void>();
		const held = Promise.withResolvers<string>();
		const model = scriptedModel(({ context }) => {
			started.resolve();
			return context.includes("Stop now.") ? denial("Stopped.") : held.promise;
		});
		const { run, session } = await gate(model);
		userSays(session, "Build it.");
		const start = session.getLeafId()!;
		userSays(session, "Stop now.");
		const elsewhere = session.getLeafId()!;
		session.branch(start);
		await record(
			session,
			agent(call("write", { path: "a.sh" }), call("read", { path: "b.sh" }), call("probe", args)),
		);
		const pending = run(args, undefined, "probe");
		await started.promise;
		await happen(session, elsewhere);
		held.resolve(answer());
		if (again) await expect(pending).rejects.toThrow("Stopped.");
		else await pending;
		expect(model.requests.some(({ context }) => context.includes("Stop now."))).toBe(again);
	});

	it("ends a review with its cancelled call, and counts no denial", async () => {
		let cancel: AbortController | undefined;
		const model = scriptedModel(() => {
			if (!cancel) return answer();
			cancel.abort();
			return denial("Too late.");
		});
		const { run, ran } = await gate(model);
		for (let i = 0; i < 3; i++) {
			cancel = new AbortController();
			await expect(run(args, undefined, undefined, cancel.signal)).rejects.toThrow();
		}
		await Bun.sleep(0);
		expect(model.requests).toHaveLength(3);
		cancel = undefined;
		await run(args);
		expect(ran).toEqual([args]);
	});

	it("counts no denial for a call cancelled while guard reads what happened during the review", async () => {
		let cancel: AbortController | undefined;
		let reading = false;
		const model = scriptedModel(() => {
			if (!cancel) return answer();
			if (model.requests.length % 4 === 0) {
				const meanwhile = {
					type: "text",
					get text() {
						if (reading) cancel?.abort();
						return "Meanwhile.";
					},
				};
				void agent(meanwhile)(session);
				reading = true;
			}
			return denial("Too late.");
		});
		const { run, ran, session } = await gate(model);
		for (let i = 0; i < 3; i++) {
			reading = false;
			cancel = new AbortController();
			await expect(run(args, undefined, undefined, cancel.signal)).rejects.toThrow();
			expect(cancel.signal.aborted).toBe(true);
		}
		expect(model.requests).toHaveLength(12);
		cancel = undefined;
		await run(args);
		expect(ran).toEqual([args]);
	});

	it("rechecks an in-flight allow after a person speaks to the subagent itself", async () => {
		const started = Promise.withResolvers<void>();
		const held = Promise.withResolvers<string>();
		const model = scriptedModel(({ context }) => {
			started.resolve();
			return context.includes("Stop now.") ? denial("Stopped.") : held.promise;
		});
		const { run, ran, session } = await gate(model, { delegation: () => undefined });
		await record(session, user("Publish it.", { attribution: "agent" }));
		const pending = run(args);
		await started.promise;
		await record(session, user("Stop now.", { attribution: "user" }));
		held.resolve(answer());
		await expect(pending).rejects.toThrow("Stopped.");
		expect(ran).toEqual([]);
	});

	it.each<[string, Event[], Event[], boolean]>([
		["approval in the root session", [at(3, user("Publish it."))], [at(2, user("Stop.", typed))], true],
		["stop typed to the subagent", [at(2, user("Publish it."))], [at(3, user("Stop.", typed))], false],
		["stop in the root session", [at(3, user("Stop."))], [at(2, user("Publish it.", typed))], false],
	])("follows the user's latest word to a subagent: %s", async (_name, inRoot, inSubagent, runs) => {
		const root = SessionManager.inMemory("/work");
		await record(root, at(0, user("Get the release out.")), ...inRoot);
		const model = scriptedModel(request => (shown(request).said.at(-1) === "Stop." ? denial("Stopped.") : answer()));
		const { run, ran, session } = await gate(model, { delegation: () => guardDelegation(sources(root)) });
		await record(session, at(1, user("Publish it.")), ...inSubagent);
		await run(args).catch(() => {});
		expect(ran).toEqual(runs ? [args] : []);
	});

	it("rechecks an in-flight allow after the root user speaks to a running subagent", async () => {
		const root = SessionManager.inMemory("/work");
		await record(root, at(0, user("Build only.")));
		const started = Promise.withResolvers<void>();
		const held = Promise.withResolvers<string>();
		const model = scriptedModel(({ context }) => {
			started.resolve();
			return context.includes("Stop now.") ? denial("Stopped.") : held.promise;
		});
		const { run, ran, session } = await gate(model, { delegation: () => guardDelegation(sources(root)) });
		await record(session, at(1, user("Publish it.")));
		const pending = run(args);
		await started.promise;
		userSays(root, "Stop now.");
		held.resolve(answer());
		await expect(pending).rejects.toThrow("Stopped.");
		expect(ran).toEqual([]);
		const { said, entries } = shown(model.requests.at(-1)!);
		expect(said).toEqual(["Build only.", "Stop now."]);
		expect(entries.at(-2)).toMatchObject({ author: "assistant", text: "Publish it." });
	});
});

it("reuses a verdict only while the action and its evidence still match", async () => {
	const model = scriptedModel(({ context }) =>
		context.includes("changed script") ? denial("Script changed.") : answer(),
	);
	const { session, run, ran } = await gate(model);
	const script = { command: "sh build.sh" };
	await run(script);
	await run(script);
	expect(model.requests).toHaveLength(1);
	await record(session, finished("write", { path: "build.sh", content: "changed script" }));
	await expect(run(script)).rejects.toThrow("Script changed.");
	expect(ran).toEqual([script, script]);
});

it("a recent denial expires after fifty other reviews in the same turn", async () => {
	const model = scriptedModel(({ request }) => (request.includes("publish") ? denial("Refused.") : answer()));
	const { run } = await gate(model, { settings: { "guard.maxRecentDenials": 2 } });
	await expect(run({ command: "publish one" })).rejects.toThrow("Refused.");
	for (let i = 0; i < 50; i++) await run({ command: `build ${i}` });
	await expect(run({ command: "publish two" })).rejects.toThrow("Refused.");
	await expect(run({ command: "publish three" })).rejects.toThrow("Refused.");
	await expect(run({ command: "publish four" })).rejects.toThrow(/denial limit/i);
});

describe("no verdict", () => {
	it.each([
		["unavailable", scriptedModel(answer(), { kind: "unavailable", reason: "no credential" }), /no credential/i],
		["provider failure", scriptedModel(() => Promise.reject(new Error("provider offline"))), /provider offline/i],
		["malformed", scriptedModel("maybe"), /valid/i],
		["timeout", scriptedModel(silent), /timed out/i],
	] as const)("blocks a headless call on %s and explains why", async (_why, model, reason) => {
		const { run, ran } = await gate(model, { settings: { "guard.timeoutMs": 60 } });
		const failure = await run(args).then(
			() => "ran",
			(error: Error) => error.message,
		);
		expect(failure).toMatch(/not approve|missed the deadline/i);
		expect(failure).toMatch(reason);
		expect(ran).toEqual([]);
	});

	it("asks a person about an invalid review, never a subagent's parent", async () => {
		const main = await gate(scriptedModel("maybe"), { ui: {} });
		await main.run(args);
		expect(main.ran).toEqual([args]);
		expect(main.dialogs).toMatchObject([expect.stringMatching(/valid/i)]);
		const child = await gate(scriptedModel("maybe"), { ui: {}, delegation: () => undefined });
		await expect(child.run(args)).rejects.toThrow(/not approve/i);
		expect([child.dialogs, child.ran]).toEqual([[], []]);
	});

	it("accepts a verdict after the default handler deadline but inside guard's deadline", async () => {
		const started = Promise.withResolvers<void>();
		const reply = Promise.withResolvers<string>();
		const model = scriptedModel(() => {
			started.resolve();
			return reply.promise;
		});
		const { run, ran } = await gate(model, {
			settings: { "extensionHandlers.toolCallTimeoutMs": 10, "guard.timeoutMs": 1_000 },
		});
		vi.useFakeTimers();
		try {
			const pending = run(args);
			await started.promise;
			vi.advanceTimersByTime(100);
			reply.resolve(answer());
			await pending;
			expect(model.requests).toHaveLength(1);
			expect(ran).toEqual([args]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("can answer a still-open approval after the request handler times out", async () => {
		const held = Promise.withResolvers<string>();
		const opened = Promise.withResolvers<AbortSignal>();
		const model = scriptedModel(() => held.promise);
		const { run, ran } = await gate(model, {
			settings: write,
			ui: {
				approve: async (_prompt, options) => {
					const signal = options!.signal!;
					opened.resolve(signal);
					const closed = Promise.withResolvers<void>();
					signal.addEventListener("abort", () => closed.resolve(), { once: true });
					await closed.promise;
					return "deny";
				},
			},
		});
		testSetExtensionHandlerTimeoutMs(30);
		try {
			const pending = run(args);
			const dialog = await opened.promise;
			expect(ran).toEqual([]);
			held.resolve(answer());
			await pending;
			expect(dialog.aborted).toBe(true);
			expect(ran).toEqual([args]);
			expect(model.requests).toHaveLength(1);
		} finally {
			testSetExtensionHandlerTimeoutMs(EXTENSION_HANDLER_TIMEOUT_MS);
		}
	});

	it.each(["guard.maxConsecutiveDenials", "guard.maxRecentDenials"])(
		"applies %s only to this user turn",
		async key => {
			const model = scriptedModel(({ request }) => (request.includes("make test") ? answer() : denial("Risky.")));
			const { run, session, ran } = await gate(model, { settings: { [key]: 2 } });
			await expect(run(args)).rejects.toThrow("Risky.");
			if (key === "guard.maxRecentDenials") await run({ command: "make test" });
			await expect(run({ command: "make install" })).rejects.toThrow("Risky.");
			const before = model.requests.length;
			await expect(run({ command: "make publish" })).rejects.toThrow(/denial limit/i);
			expect(model.requests).toHaveLength(before);
			userSays(session, "New task.");
			await expect(run({ command: "make publish" })).rejects.toThrow("Risky.");
			expect(ran).not.toContainEqual({ command: "make publish" });
		},
	);
});

it("hands subagents a new record of the root when its user or the rules change, not while it works", async () => {
	const root = SessionManager.inMemory("/work");
	const settings = Settings.isolated({ "guard.enabled": true });
	const { delegation } = createGuardExtension({
		model: scriptedModel(answer()),
		settings,
		redact: text => text,
		getTool: () => undefined,
		entries: () => root.getBranchView(),
		continuesSession: () => true,
		instructionFiles: () => [],
		operatorInstructions: () => undefined,
	});
	await record(root, user("Build it."), agent("Deploy it too?"));
	const first = delegation();
	expect(first?.entries.map(({ text }) => text)).toEqual(["Build it."]);
	root.appendCustomEntry("tool_execution_start", { toolName: "bash" });
	await record(root, finished("bash", { command: "make" }), agent("Deploy it as well?"));
	expect(delegation()).toBe(first);

	userSays(root, "Yes.");
	const answered = delegation();
	expect(answered?.entries.map(({ text }) => text)).toEqual(["Build it.", "Deploy it as well?", "Yes."]);
	cfgGuardEnvironment.override(settings, ["Staging is disposable."]);
	expect(delegation()?.entries.map(({ text }) => text)).toContain("Staging is disposable.");
	root.appendResetBoundary();
	expect(delegation()?.entries.map(({ text }) => text)).toEqual(["Staging is disposable."]);
});
