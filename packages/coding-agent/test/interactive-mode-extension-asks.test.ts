import { beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type {
	AskRequestedEvent,
	AskResolvedEvent,
	ExtensionAskAnswer,
	ExtensionContext,
	ExtensionFactory,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { AskTool } from "@oh-my-pi/pi-coding-agent/tools/ask";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { useModeHarness } from "./helpers/tcodingagen19";

const FORM = `<form><p>Choose the database</p>
<label><input name="db" type="radio" value="sqlite" checked>SQLite</label>
<label>Port <input name="port" type="number" value="42"></label>
<input name="token" type="hidden" value="fixed"></form>`;
const DECK = `<form><booldeck yes="Keep" no="Drop">
<card name="first"><p>Keep this?</p></card><card name="second"><p>Decide later?</p></card>
</booldeck></form>`;

describe("interactive asks from a loaded extension", () => {
	let runner: ExtensionRunner;
	let runtime: ExtensionRuntime;
	let extension: ExtensionContext;
	let nextRequest: PromiseWithResolvers<AskRequestedEvent>;
	let nextResolution: PromiseWithResolvers<AskResolvedEvent>;
	let onRequest: ((event: AskRequestedEvent, ctx: ExtensionContext) => void) | undefined;
	const h = useModeHarness({
		startTerminal: true,
		session: ({ dir, sessionManager, modelRegistry }) => {
			runtime = new ExtensionRuntime();
			runner = new ExtensionRunner([], runtime, dir, sessionManager, modelRegistry);
			return {
				extensionRunner: runner,
				settings: Settings.isolated({
					"startup.quiet": true,
					"speech.enabled": false,
					"ask.notify": "off",
					"completion.notify": "off",
				}),
			};
		},
	});

	async function load(name: string, factory: ExtensionFactory): Promise<void> {
		await runner.addExtensions([await loadExtensionFromFactory(factory, h.dir, new EventBus(), runtime, name)]);
	}

	beforeEach(async () => {
		nextRequest = Promise.withResolvers();
		nextResolution = Promise.withResolvers();
		onRequest = undefined;
		await load("ask-observer", pi => {
			pi.on("session_start", (_event, ctx) => {
				extension = ctx;
			});
			pi.on("ask_requested", (event, ctx) => {
				nextRequest.resolve(event);
				onRequest?.(event, ctx);
			});
			pi.on("ask_resolved", event => {
				nextResolution.resolve(event);
			});
		});
		await h.mode.init({ suppressWelcomeIntro: true });
	});

	function runAsk(html = FORM, signal?: AbortSignal, hasUI = true) {
		const abort = vi.fn();
		const context: AgentToolContext = {
			abort,
			hasUI,
			ui: h.mode.getToolUIContext(),
			isIdle: () => !h.session.isStreaming,
			hasQueuedMessages: () => h.session.queuedMessageCount > 0,
			model: h.model,
			modelRegistry: h.modelRegistry,
			sessionManager: h.session.sessionManager,
		};
		const tool = new AskTool({ settings: h.session.settings } as ToolSession);
		return { abort, result: tool.execute("provider-call", { html }, signal, undefined, context) };
	}

	it("refuses an omitted prefill, then closes the desk for one extension's complete answer", async () => {
		const loser = Promise.withResolvers<boolean>();
		await load("other-bridge", pi => {
			pi.on("ask_requested", (event, ctx) => {
				loser.resolve(ctx.resolveAsk(event.askId, "cancel"));
			});
		});
		const outcomes: Array<{ applied: boolean; visible: boolean }> = [];
		onRequest = (ask, ctx) => {
			const answers: ExtensionAskAnswer[] = [{ data: { db: "sqlite" } }, { data: { db: "sqlite", port: "42" } }];
			for (const answer of answers) {
				const applied = ctx.resolveAsk(ask.askId, answer);
				outcomes.push({ applied, visible: h.mode.isAskWaiting });
			}
		};
		const { result } = runAsk();
		const ask = await nextRequest.promise;
		expect(ask).toMatchObject({ html: FORM, toolCallId: "provider-call", sessionId: h.session.sessionId });
		expect(ask.form.fields[1]).toMatchObject({ name: "port", value: "42", type: "number" });
		expect(outcomes).toEqual([
			{ applied: false, visible: true },
			{ applied: true, visible: false },
		]);
		expect(await loser.promise).toBe(false);
		expect((await result).content).toEqual([
			{
				type: "text",
				text: `User answers:\n${JSON.stringify({ token: "fixed", db: "sqlite", port: 42 }, null, 2)}`,
			},
		]);
		expect(await nextResolution.promise).toMatchObject({ askId: ask.askId, status: "answered", by: "extension" });
	});

	it("accepts the desk's answer and rejects a late extension answer", async () => {
		const { result } = runAsk();
		const ask = await nextRequest.promise;
		await h.term.waitFor(rows => rows.some(row => row.includes("Choose the database")));
		h.term.press("tab");
		h.term.press("tab");
		h.term.press("enter");
		expect((await result).content).toEqual([
			{
				type: "text",
				text: `User answers:\n${JSON.stringify({ token: "fixed", db: "sqlite", port: 42 }, null, 2)}`,
			},
		]);
		expect(extension.resolveAsk(ask.askId, "cancel")).toBe(false);
		expect(await nextResolution.promise).toMatchObject({ askId: ask.askId, status: "answered", by: "local" });
	});

	it("lets an extension loaded after the request discover and cancel the form", async () => {
		const { result, abort } = runAsk();
		const request = await nextRequest.promise;
		const discovered = Promise.withResolvers<AskRequestedEvent[]>();
		await load("late-bridge", pi => {
			pi.on("session_start", (_event, ctx) => {
				const asks = ctx.getPendingAsks();
				discovered.resolve(asks);
				ctx.resolveAsk(asks[0]!.askId, "cancel");
			});
		});
		expect(await discovered.promise).toEqual([request]);
		await expect(result).rejects.toThrow("Ask tool was cancelled by the user");
		expect(abort).toHaveBeenCalledTimes(1);
		expect(extension.getPendingAsks()).toEqual([]);
		expect(await nextResolution.promise).toMatchObject({ status: "cancelled", by: "extension" });
	});

	it("reports turn abort as local cancellation and refuses the stale id", async () => {
		const abort = new AbortController();
		const { result } = runAsk(FORM, abort.signal);
		const ask = await nextRequest.promise;
		abort.abort();
		expect(extension.resolveAsk(ask.askId, { data: { db: "sqlite", port: 1 } })).toBe(false);
		await expect(result).rejects.toThrow("Ask input was cancelled");
		expect(extension.getPendingAsks()).toEqual([]);
		expect(h.mode.isAskWaiting).toBe(false);
		expect(await nextResolution.promise).toMatchObject({ status: "cancelled", by: "local" });
	});

	it("reports the mounted idle deadline and submits the desk's draft when it expires", async () => {
		const form = h.mode.getToolUIContext()!.formDialog!(FORM, { asAsk: {}, timeout: 1000 });
		const event = await nextRequest.promise;
		const initial = event.deadline!;
		expect(initial).toBeGreaterThan(Date.now());
		await h.term.waitFor(rows => rows.some(row => row.includes("Choose the database")));
		h.term.press("tab");
		await h.term.settle();
		expect(extension.getPendingAsks()[0]?.deadline).toBeGreaterThan(initial);
		expect(await form).toMatchObject({ data: { token: "fixed", db: "sqlite", port: 42 }, timedOut: true });
		expect(extension.resolveAsk(event.askId, "cancel")).toBe(false);
		expect(await nextResolution.promise).toMatchObject({ status: "answered", by: "local", timedOut: true });
	});

	it("delivers card notes and explicit skips in the model's submitted shape", async () => {
		const { result } = runAsk(DECK);
		const ask = await nextRequest.promise;
		expect(ask.form.cards.map(card => card.name)).toEqual(["first", "second"]);
		expect(extension.resolveAsk(ask.askId, { data: { first: false } })).toBe(false);
		expect(
			extension.resolveAsk(ask.askId, {
				data: { first: false, second: null },
				notes: { second: "not yet", first: "too\nlarge" },
			}),
		).toBe(true);
		expect((await result).details?.notes).toEqual([
			{ name: "first", question: "Keep this?", option: "Drop", value: false, text: "too large" },
			{ name: "second", question: "Decide later?", option: "Skip", text: "not yet" },
		]);
	});

	it("keeps queued forms independent even if their provider call ids match", async () => {
		const ui = h.mode.getToolUIContext()!;
		const first = ui.formDialog!(FORM, { asAsk: { toolCallId: "same" } });
		const second = ui.formDialog!(FORM, { asAsk: { toolCallId: "same" }, timeout: 2000 });
		const [a, b] = extension.getPendingAsks();
		expect(b?.askId).not.toBe(a?.askId);
		expect(b?.deadline).toBeUndefined();
		expect(extension.resolveAsk(a!.askId, "cancel")).toBe(true);
		expect(extension.getPendingAsks()[0]?.deadline).toBeGreaterThan(Date.now());
		expect(extension.resolveAsk(b!.askId, { data: { db: "sqlite", port: 3 } })).toBe(true);
		expect(await first).toBeUndefined();
		expect(await second).toMatchObject({ data: { token: "fixed", db: "sqlite", port: 3 } });
	});

	it("does not expose headless asks, private extension forms, or password forms", async () => {
		await expect(runAsk(FORM, undefined, false).result).rejects.toThrow("Ask tool requires interactive mode");
		const modal = new AbortController();
		const form = extension.ui.formDialog!(FORM, { signal: modal.signal });
		expect(extension.getPendingAsks()).toEqual([]);
		expect(extension.resolveAsk("unknown", "cancel")).toBe(false);
		modal.abort();
		expect(await form).toBeUndefined();

		const abort = new AbortController();
		const { result } = runAsk(`<form><input type="password" name="password"></form>`, abort.signal);
		expect(h.mode.isAskWaiting).toBe(true);
		expect(extension.getPendingAsks()).toEqual([]);
		abort.abort();
		await expect(result).rejects.toThrow("Ask input was cancelled");
	});

	it("refuses unavailable, repeated and blank choices instead of taking them as Other text", async () => {
		const { result } = runAsk(`<form><p>Choose</p>
<label><input name="db" type="radio" value="a" checked>A</label>
<label><input name="db" type="radio" value="b" disabled>B</label>
<label><input name="tags" type="checkbox" value="x">X</label>
<label><input name="tags" type="checkbox" value="same">First</label>
<label><input name="tags" type="checkbox" value="same">Second</label></form>`);
		const { askId } = await nextRequest.promise;
		for (const data of [
			{ db: "b", tags: [] },
			{ db: "", tags: [] },
			{ db: " ", tags: [] },
			{ db: "a", tags: ["x", "x"] },
			{ db: "a", tags: ["same", "same", "same"] },
			{ db: "a", tags: ["x", ""] },
		]) {
			expect(extension.resolveAsk(askId, { data })).toBe(false);
		}
		expect(h.mode.isAskWaiting).toBe(true);
		expect(extension.resolveAsk(askId, { data: { db: "my own", tags: ["same", "same", "typed"] } })).toBe(true);
		expect((await result).content).toEqual([
			{
				type: "text",
				text: `User answers:\n${JSON.stringify({ db: "my own", tags: ["same", "same", "typed"] }, null, 2)}`,
			},
		]);
	});

	it("keeps a form with a known secret at the desk and still relays one without", async () => {
		const secret = "fixture-secret-7f3a91";
		await h.session.registerNamedSecret("database", secret);
		const ui = h.mode.getToolUIContext()!;
		const abort = new AbortController();
		const local = ui.formDialog!(`<form><label>${secret} <input name="port"></label></form>`, {
			asAsk: {},
			signal: abort.signal,
		});
		expect(h.mode.isAskWaiting).toBe(true);
		expect(extension.getPendingAsks()).toEqual([]);
		abort.abort();
		expect(await local).toBeUndefined();

		const relayed = ui.formDialog!(FORM, { asAsk: {} });
		const asks = extension.getPendingAsks();
		expect(asks.map(ask => ask.html)).toEqual([FORM]);
		expect(extension.resolveAsk(asks[0]!.askId, { data: { db: "sqlite", port: 7 } })).toBe(true);
		expect(await relayed).toMatchObject({ data: { token: "fixed", db: "sqlite", port: 7 } });
	});

	it("cancels the visible and the queued form when the session switches, without showing the queued one", async () => {
		const resolutions: AskResolvedEvent[] = [];
		await load("resolution-log", pi => {
			pi.on("ask_resolved", event => {
				resolutions.push(event);
			});
		});
		const ui = h.mode.getToolUIContext()!;
		const mounts = vi.spyOn(h.mode, "dialogVim");
		const visible = ui.formDialog!(FORM, { asAsk: {} });
		const queued = ui.formDialog!(FORM, { asAsk: {} });
		const ids = extension.getPendingAsks().map(ask => ask.askId);
		expect(ids).toHaveLength(2);
		expect(mounts).toHaveBeenCalledTimes(1);

		expect(await h.session.newSession()).toBe(true);
		expect(await Promise.all([visible, queued])).toEqual([undefined, undefined]);
		await h.term.settle();
		expect(mounts).toHaveBeenCalledTimes(1);
		expect(h.mode.isAskWaiting).toBe(false);
		expect(extension.getPendingAsks()).toEqual([]);
		expect(resolutions.map(event => event.askId).sort()).toEqual(ids.sort());
		for (const event of resolutions) expect(event).toMatchObject({ status: "cancelled", by: "local" });
	});

	it("leaves the form open and answerable when a session switch rolls back", async () => {
		let switched = false;
		await load("switch-log", pi => {
			pi.on("session_switch", () => {
				switched = true;
			});
		});
		const form = h.mode.getToolUIContext()!.formDialog!(FORM, { asAsk: {} });
		const { askId } = await nextRequest.promise;
		vi.spyOn(h.session.agent, "replaceMessages").mockImplementationOnce(() => {
			throw new Error("switch failed");
		});
		await expect(h.session.switchSession(path.join(h.dir, "other.jsonl"))).rejects.toThrow("switch failed");
		expect(switched).toBe(true);
		expect(h.mode.isAskWaiting).toBe(true);
		expect(extension.getPendingAsks().map(ask => ask.askId)).toEqual([askId]);
		expect(extension.resolveAsk(askId, { data: { db: "sqlite", port: 5 } })).toBe(true);
		expect(await form).toMatchObject({ data: { token: "fixed", db: "sqlite", port: 5 } });
	});
});
