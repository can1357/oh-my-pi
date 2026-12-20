/**
 * Contract (#4049 follow-up): a writable TUI guest answers host `ui-request`
 * frames through the hook selector/editor seam (explicit cancel included),
 * honors `ui-request-end` as dismiss-without-responding, and clears stale
 * presentations on resync/leave. The host enforces the protocol version,
 * races mirrored dialogs against the local one, and maps guest answers for
 * ask and HTML-form dialogs back to the original options.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fsp from "node:fs/promises";
import { CollabGuestLink } from "@oh-my-pi/pi-coding-agent/collab/guest";
import { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
import { COLLAB_PROTO, type CollabFrame } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import * as registry from "@oh-my-pi/pi-coding-agent/collab/registry";
import type {
	ExtensionAskDialogQuestion,
	ExtensionUIDialogOptions,
	ExtensionUISelectItem,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionUiController } from "@oh-my-pi/pi-coding-agent/modes/controllers/extension-ui-controller";
import type { InteractiveModeContext, InteractiveSelectorDialogOptions } from "@oh-my-pi/pi-coding-agent/modes/types";
import { MAX_AUTO_REJOINS } from "@oh-my-pi/pi-wire";
import { createInteractiveModeContext } from "../helpers/interactive-mode-context";
import {
	defer,
	guestContext,
	hostContext,
	joinRawGuest,
	joinWelcomed,
	type RawGuest,
	runDeferred,
	type ScriptedRoom,
	scriptedRoom,
	startHost,
} from "../helpers/tcodingagen21";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";
import { instrumentRelay, waitFor } from "./helpers/throttled-host";

beforeEach(() => {
	installInMemoryRelay();
	spyOn(Bun, "write").mockResolvedValue(0);
	spyOn(fsp, "rename").mockResolvedValue(undefined);
});

afterEach(async () => {
	await runDeferred();
	vi.restoreAllMocks();
	uninstallInMemoryRelay();
});

// ── TUI guest presenting host asks ──────────────────────────────────────────

/** One hook-dialog presentation captured from the guest link. */
interface DialogStub {
	kind: "select" | "editor";
	title: string;
	options?: ExtensionUISelectItem[];
	prefill?: string;
	dialogOptions?: ExtensionUIDialogOptions;
	/** Flipped when the guest dismissed the presentation via the abort signal. */
	aborted: boolean;
	whenAborted: Promise<void>;
	/** Simulate the user submitting (string) or cancelling (undefined). */
	settle(value: string | undefined): void;
}

/** A scripted room whose guest presents asks through recorded dialog stubs. */
async function openGuest(readOnly = false) {
	const dialogs: DialogStub[] = [];
	let taken = 0;
	let presented = Promise.withResolvers<void>();
	const present = (fields: Omit<DialogStub, "aborted" | "whenAborted" | "settle">): Promise<string | undefined> => {
		const result = Promise.withResolvers<string | undefined>();
		const aborted = Promise.withResolvers<void>();
		let settled = false;
		const stub: DialogStub = {
			...fields,
			aborted: false,
			whenAborted: aborted.promise,
			settle: value => {
				if (settled) return;
				settled = true;
				result.resolve(value);
			},
		};
		// Mirror ExtensionUiController.#presentDialog: an abort settles with undefined and dismisses.
		fields.dialogOptions?.signal?.addEventListener(
			"abort",
			() => {
				stub.aborted = true;
				aborted.resolve();
				stub.settle(undefined);
			},
			{ once: true },
		);
		dialogs.push(stub);
		presented.resolve();
		presented = Promise.withResolvers();
		return result.promise;
	};
	const room = await scriptedRoom({
		welcome: readOnly ? { readOnly: true } : undefined,
		ctx: {
			showHookSelector: (
				title: string,
				options: ExtensionUISelectItem[],
				dialogOptions?: InteractiveSelectorDialogOptions,
			) => present({ kind: "select", title, options, dialogOptions }),
			showHookEditor: (title: string, prefill?: string, dialogOptions?: ExtensionUIDialogOptions) =>
				present({ kind: "editor", title, prefill, dialogOptions }),
		},
	});
	return {
		room,
		dialogs,
		async nextDialog(): Promise<DialogStub> {
			while (dialogs.length <= taken) await presented.promise;
			return dialogs[taken++]!;
		},
		responses: () =>
			room.received.filter(frame => frame.t === "ui-response").map(({ reqId, value }) => ({ reqId, value })),
	};
}

const ask = (reqId: number, title: string, options = ["Go"]): CollabFrame => ({
	t: "ui-request",
	request: { reqId, kind: "select", title, options },
});

describe("collab TUI guest ui-request handling (#4049)", () => {
	it("presents a select ui-request through the hook selector and round-trips the answer", async () => {
		const { room, nextDialog } = await openGuest();
		room.send({
			t: "ui-request",
			request: {
				reqId: 1,
				kind: "select",
				title: "Deploy?",
				options: ["Yes", { label: "No", description: "abort the deploy" }],
				initialIndex: 1,
				selectionMarker: "radio",
				checkedIndices: [0],
				markableCount: 2,
				helpText: "pick one",
			},
		});
		const dialog = await nextDialog();
		expect(dialog).toMatchObject({
			kind: "select",
			title: "Deploy?",
			options: ["Yes", { label: "No", description: "abort the deploy" }],
			dialogOptions: {
				initialIndex: 1,
				selectionMarker: "radio",
				checkedIndices: [0],
				markableCount: 2,
				helpText: "pick one",
			},
		});
		dialog.settle("Yes");
		expect(await room.nextReceived("ui-response")).toMatchObject({ reqId: 1, value: "Yes" });
	});

	it("presents an editor ui-request and sends an explicit cancel as ui-response without a value", async () => {
		const { room, nextDialog } = await openGuest();
		room.send({
			t: "ui-request",
			request: { reqId: 2, kind: "editor", title: "Edit the prompt", prefill: "draft text" },
		});
		const dialog = await nextDialog();
		expect(dialog).toMatchObject({ kind: "editor", title: "Edit the prompt", prefill: "draft text" });
		// Escape must still answer, like web's Cancel.
		dialog.settle(undefined);
		const response = await room.nextReceived("ui-response");
		expect(response.reqId).toBe(2);
		expect(response.value).toBeUndefined();
	});

	it("dismisses the presentation on ui-request-end and never responds for the ended request", async () => {
		const { room, nextDialog, responses } = await openGuest();
		room.send(ask(3, "Answered elsewhere", ["A"]));
		const dialog = await nextDialog();
		expect(dialog.aborted).toBe(false);
		room.send({ t: "ui-request-end", reqId: 3 });
		await dialog.whenAborted;
		// A late settle on the dismissed dialog must also stay silent.
		dialog.settle("A");

		// Wire ordering proves silence: the next request's response is the only one ever received.
		room.send(ask(4, "Next", ["B"]));
		(await nextDialog()).settle("B");
		await room.nextReceived("ui-response");
		expect(responses()).toEqual([{ reqId: 4, value: "B" }]);
	});

	it("clears stale presentations on resync and answers the replayed request exactly once", async () => {
		const { room, nextDialog, responses } = await openGuest();
		room.send(ask(7, "Pending ask"));
		const first = await nextDialog();
		// Resync: the host re-welcomes and replays every pending request (CollabHost.#handleHello).
		room.sendWelcome();
		room.send(ask(7, "Pending ask"));
		await first.whenAborted;
		const replay = await nextDialog();
		expect(replay).toMatchObject({ title: "Pending ask", aborted: false });
		replay.settle("Go");
		await room.nextReceived("ui-response");
		expect(responses()).toEqual([{ reqId: 7, value: "Go" }]);
	});

	it("dismisses a pending presentation on leave without responding", async () => {
		const { room, nextDialog, responses } = await openGuest();
		room.send({ t: "ui-request", request: { reqId: 9, kind: "editor", title: "Still open" } });
		const dialog = await nextDialog();
		await room.guest.leave("user left");
		await dialog.whenAborted;
		expect(responses()).toEqual([]);
	});

	it("never presents ui-requests on a read-only link", async () => {
		const { room, dialogs, responses } = await openGuest(true);
		room.send(ask(11, "Should not show", ["X"]));
		await room.barrier();
		expect(dialogs).toHaveLength(0);
		expect(responses()).toEqual([]);
	});
});

describe("collab TUI guest resync", () => {
	const hellos = (room: ScriptedRoom) => room.received.filter(frame => frame.t === "hello").length - 1;
	const resync: CollabFrame = { t: "error", message: "rejoin to resync", resync: true };

	/** Record every `ms` timer the guest arms while still running it for real. */
	function captureTimeouts(ms: number): (() => void)[] {
		const captured: (() => void)[] = [];
		const realSetTimeout = globalThis.setTimeout;
		spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, delay?: number, ...args: unknown[]) => {
			if (delay === ms) captured.push(fn);
			return realSetTimeout(fn, delay, ...args);
		}) as typeof setTimeout);
		return captured;
	}

	it("re-sends hello when the host drops it, up to the rejoin cap", async () => {
		const { room } = await openGuest();
		for (let i = 1; i <= MAX_AUTO_REJOINS; i++) {
			room.send(resync);
			await waitFor(() => hellos(room) === i, `guest never re-sent hello for resync ${i}`);
			await room.barrier();
		}
		room.send(resync);
		await room.barrier();
		expect(hellos(room)).toBe(MAX_AUTO_REJOINS);
	});

	it.each([
		["the rejoin's snapshot stops arriving", 2],
		["the rejoin's welcome never arrives", undefined],
	])("says hello again when %s", async (_, entryCount) => {
		const { room } = await openGuest();
		// A welcome that promises entries and then nothing, or (a full send queue) no answer at all.
		room.hostSocket.onFrame = frame => {
			room.received.push(frame);
			if (frame.t === "hello" && entryCount) room.sendWelcome({ entryCount });
		};
		const timeouts = captureTimeouts(30_000);
		room.send(resync);
		await waitFor(() => hellos(room) === 1, "guest never re-sent hello for the resync");
		if (entryCount) await room.barrier();
		// The welcome timer, then the snapshot-progress timer the welcome armed.
		expect(timeouts).toHaveLength(entryCount ? 2 : 1);
		timeouts.at(-1)!();
		await waitFor(() => hellos(room) === 2, "guest stayed frozen waiting on the host");
	});
});

// ── Host-side protocol and dialog races ──────────────────────────────────────

describe("collab proto handshake (#4049: ui-request frames require COLLAB_PROTO >= 3)", () => {
	it("host rejects a stale-proto hello with a protocol-mismatch error and never welcomes or admits the guest", async () => {
		const host = await startHost(hostContext());
		const guest = await joinRawGuest(host.link, { proto: COLLAB_PROTO - 1 });
		const reply = await guest.expect("error");
		expect(reply.message).toContain("protocol mismatch");
		expect(reply.message).toContain(`host speaks v${COLLAB_PROTO}`);
		expect(reply.message).toContain(`guest sent v${COLLAB_PROTO - 1}`);
		// Never admitted: a host ask is retained for a later writer, not exposed to the stale peer.
		expect(host.participants.filter(p => p.role !== "host")).toEqual([]);
		const abort = new AbortController();
		const pending = host.requestGuestUi({ kind: "select", title: "anyone?", options: ["Yes"] }, abort.signal);
		abort.abort();
		expect(await pending).toEqual({ kind: "unavailable" });
	});

	it("CollabGuestLink.join fails fast with the host's rejection message instead of hanging for the welcome", async () => {
		const { room } = await openGuest();
		await room.guest.leave("rejoin");
		room.hostSocket.onFrame = frame => {
			if (frame.t === "hello") {
				room.send({
					t: "error",
					message: `protocol mismatch: host speaks v${COLLAB_PROTO + 1}, guest sent v${frame.proto}`,
				});
			}
		};
		const guest = new CollabGuestLink(guestContext());
		defer(() => guest.leave("test cleanup").catch(() => {}));
		await expect(guest.join(room.link)).rejects.toThrow(/protocol mismatch/);
	});
});

/** One local hook-dialog presentation captured from the stub controller. */
interface LocalDialogStub {
	title: string;
	signal: AbortSignal | undefined;
	settle(value: string | undefined): void;
}

/** ExtensionUiController recording local selector presentations instead of mounting them. */
class StubDialogController extends ExtensionUiController {
	readonly localDialogs: LocalDialogStub[] = [];

	override showHookSelector(
		title: string,
		_options: ExtensionUISelectItem[],
		dialogOptions?: InteractiveSelectorDialogOptions,
	): Promise<string | undefined> {
		const { promise, resolve } = Promise.withResolvers<string | undefined>();
		dialogOptions?.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
		this.localDialogs.push({ title, signal: dialogOptions?.signal, settle: resolve });
		return promise;
	}
}

// `#raceCollabDialog` mirrors a hook dialog to writers. Teardown settles guest asks as `unavailable`,
// which is not a guest answer: the local dialog keeps running. Only a guest settlement dismisses it.
describe("collab host dialog vs teardown (#4049 follow-up)", () => {
	async function openRace(withGuest = true) {
		const ctx = hostContext();
		const host = await startHost(ctx);
		const controller = new StubDialogController(ctx);
		const guest = withGuest ? await joinWelcomed(host.link) : undefined;
		const result = controller.showCollabAwareSelector("Deploy?", ["Yes", "No"]);
		const dialog = controller.localDialogs[0];
		if (!dialog) throw new Error("expected the local dialog to be presented alongside the guest ask");
		return { host, guest, result, dialog };
	}

	it("lets a later writer dismiss a host dialog that was opened with no peers", async () => {
		const { host, result, dialog } = await openRace(false);
		const guest = await joinWelcomed(host.link);
		// A directed reply after hello: a missing replay fails without relying on a timeout.
		guest.barrier();
		const { request } = await guest.expect("ui-request");
		expect(request.title).toBe("Deploy?");
		guest.send({ t: "ui-response", reqId: request.reqId, value: undefined });
		expect(await result).toBeUndefined();
		expect(dialog.signal?.aborted).toBe(true);
	});

	it("keeps the local dialog running through collab teardown and returns its eventual answer", async () => {
		const { host, result, dialog } = await openRace();
		await host.stop("host stopped collab");
		dialog.settle("stay-local");
		expect(await result).toBe("stay-local");
		expect(dialog.signal?.aborted).toBe(false);
	});

	it.each([undefined, "No"])("dismisses the local dialog and returns the guest's settlement %p", async value => {
		const { guest, result, dialog } = await openRace();
		const { request } = await guest!.expect("ui-request");
		guest!.send({ t: "ui-response", reqId: request.reqId, value });
		expect(await result).toBe(value);
		expect(dialog.signal?.aborted).toBe(true);
	});

	it("preserves a guest answer of 'unavailable' as answered, not transport-unavailable (#4375)", async () => {
		const host = await startHost(hostContext());
		const guest = await joinWelcomed(host.link);
		const pending = host.requestGuestUi({ kind: "select", title: "Status?", options: ["available", "unavailable"] });
		const { request } = await guest.expect("ui-request");
		guest.send({ t: "ui-response", reqId: request.reqId, value: "unavailable" });
		expect(await pending).toEqual({ kind: "answered", value: "unavailable" });
	});
});

// ── Ask and form dialogs mirrored to a guest ────────────────────────────────

/** Host context with the shell surface the local ask dialog mounts on; it is never driven, so the guest wins. */
function askContext(): InteractiveModeContext {
	const ui = createInteractiveModeContext();
	return hostContext({
		shell: ui.shell,
		composer: ui.composer,
		hud: ui.hud,
		keybindings: ui.keybindings,
		showEditorAreaDialog: ui.showEditorAreaDialog,
		editorAreaDialogOpen: ui.editorAreaDialogOpen,
		interceptInput: ui.interceptInput,
		dialogVim: ui.dialogVim,
		closeLinkBrowser: () => {},
	});
}

async function openAsk() {
	const ctx = askContext();
	const host = await startHost(ctx);
	return { ctx, host, controller: new ExtensionUiController(ctx), guest: await joinWelcomed(host.link) };
}

/** Next select ui-request, skipping dismissal frames between rounds, with its string labels. */
async function nextSelect(guest: RawGuest) {
	const frame = await guest.until("ui-request");
	if (frame.request.kind !== "select") throw new Error(`expected select, got ${frame.request.kind}`);
	return { ...frame.request, labels: frame.request.options.map(o => (typeof o === "string" ? o : o.label)) };
}

async function answerSelect(guest: RawGuest, value: string) {
	const request = await nextSelect(guest);
	expect(JSON.stringify(request)).not.toContain("\r");
	guest.send({ t: "ui-response", reqId: request.reqId, value });
	return request;
}

describe("guest ask host reconnect", () => {
	it.each(["guest", "host"])("lets a writer answer an open ask after a %s disconnect", async disconnect => {
		const probe = instrumentRelay(installInMemoryRelay(), { throttle: false });
		const { host, controller, guest } = await openAsk();
		const abort = new AbortController();
		defer(() => abort.abort());
		const result = controller.showAskDialog(
			[{ id: "lock", question: "How should it lock?", options: [{ label: "ACCESS EXCLUSIVE" }] }],
			{ signal: abort.signal },
		);
		await guest.expect("ui-request");
		if (disconnect === "host") {
			const previous = probe.hostSocket();
			previous.close();
			await waitFor(() => probe.hostSocket() !== previous && host.relayConnected, "host did not reconnect");
		} else {
			guest.close();
		}
		const rejoined = await joinWelcomed(host.link);
		rejoined.barrier();
		const { request } = await rejoined.expect("ui-request");
		rejoined.send({ t: "ui-response", reqId: request.reqId, value: "ACCESS EXCLUSIVE" });
		expect(await result).toMatchObject({
			kind: "submit",
			results: [{ id: "lock", selectedOptions: ["ACCESS EXCLUSIVE"] }],
		});
	});
});

describe("guest ask room ownership", () => {
	it.each(["next question", "custom answer"])("does not mirror a %s to a successor room", async followup => {
		const { ctx, host, controller, guest } = await openAsk();
		const successor = new CollabHost(ctx);
		defer(() => successor.stop("test done"));
		const abort = new AbortController();
		defer(() => abort.abort());
		const replaced = Promise.withResolvers<void>();
		const requestGuestUi = host.requestGuestUi.bind(host);
		spyOn(host, "requestGuestUi").mockImplementation((request, signal) => {
			const response = requestGuestUi(request, signal);
			// The settled-answer / suspended-loop boundary: ending the old room cannot unsettle this answer.
			void response?.then(() => {
				void host.stop("replaced");
				ctx.collabHost = successor;
				replaced.resolve();
			});
			return response;
		});
		const questions: ExtensionAskDialogQuestion[] = [
			{ id: "first", question: "Original room question?", options: [{ label: "Alpha" }] },
		];
		if (followup === "next question") {
			questions.push({ id: "second", question: "Private next question?", options: [{ label: "Beta" }] });
		}
		const result = controller.showAskDialog(questions, { signal: abort.signal });
		await answerSelect(guest, followup === "next question" ? "Alpha" : "Other (type your own)");
		await replaced.promise;
		await Bun.sleep(0);
		// Pending requests replay to the next writer even before start(): the successor holds none.
		expect(successor.inputRequired).toBe(false);
		abort.abort();
		expect(await result).toBeUndefined();
	});
});

describe("guest ask dialog mapping", () => {
	it("offers Next before anything is checked and submits the empty answer", async () => {
		const publish = spyOn(registry, "publishCollabHost");
		const { controller, guest } = await openAsk();
		const result = controller.showAskDialog([
			{ id: "q1", question: "Pick several?", options: [{ label: "Option A" }, { label: "Option B" }], multi: true },
		]);
		const select = await nextSelect(guest);
		expect(publish.mock.calls[0]![0].snapshot().inputKind).toBe("ask");
		expect(select.labels).toContain("Next →");
		expect(select).not.toHaveProperty("ask");
		guest.send({ t: "ui-response", reqId: select.reqId, value: "Next →" });
		const settled = await result;
		expect(settled).toMatchObject({ kind: "submit", results: [{ selectedOptions: [] }] });
		if (settled?.kind === "submit") expect(settled.results[0]?.customInput).toBeUndefined();
	});

	it("sends sanitized display copies to the guest while echoing original labels", async () => {
		const { controller, guest } = await openAsk();
		const result = controller.showAskDialog([
			{
				id: "q1",
				question: "Pick\r\rone?",
				options: [{ label: "Retry\rnow", description: "Try\r\ragain." }, { label: "Abort" }],
			},
		]);
		expect((await answerSelect(guest, "Retry now")).labels.slice(0, 2)).toEqual(["Retry now", "Abort"]);
		expect(await result).toMatchObject({
			kind: "submit",
			results: [{ options: ["Retry\rnow", "Abort"], selectedOptions: ["Retry\rnow"] }],
		});
	});

	it("maps multi-select guest toggles back to original labels", async () => {
		const { controller, guest } = await openAsk();
		const result = controller.showAskDialog([
			{ id: "q2", question: "Pick\rseveral?", options: [{ label: "Gamma\rG" }, { label: "Delta" }], multi: true },
		]);
		await answerSelect(guest, "Gamma G");
		expect((await answerSelect(guest, "Next →")).labels).toContain("Next →");
		expect(await result).toMatchObject({
			kind: "submit",
			results: [{ options: ["Gamma\rG", "Delta"], selectedOptions: ["Gamma\rG"] }],
		});
	});

	it("disambiguates guest rows that sanitize alike and keeps sentinel actions", async () => {
		const { controller, guest } = await openAsk();
		const result = controller.showAskDialog([
			{ id: "q3", question: "Retry?", options: [{ label: "Retry\rnow" }, { label: "Retry now" }] },
			{ id: "q4", question: "Discuss?", options: [{ label: "Chat\rabout this" }, { label: "Beta" }] },
		]);
		// The second row answers the second original, not the first.
		expect((await answerSelect(guest, "Retry now (2)")).labels.slice(0, 2)).toEqual(["Retry now", "Retry now (2)"]);
		// Sanitized sentinel text answers the option, not a chat redirect.
		expect((await answerSelect(guest, "Chat about this (2)")).labels.slice(0, 2)).toEqual([
			"Chat about this (2)",
			"Beta",
		]);
		expect(await result).toMatchObject({
			kind: "submit",
			results: [{ selectedOptions: ["Retry now"] }, { selectedOptions: ["Chat\rabout this"] }],
		});
	});

	it("coerces malformed guest questions instead of rejecting the race", async () => {
		const { controller, guest } = await openAsk();
		// A JS extension can omit the string `question` field.
		const result = controller.showAskDialog([
			{ id: "q1", options: [{ label: "Alpha" }] },
		] as unknown as ExtensionAskDialogQuestion[]);
		expect((await answerSelect(guest, "Alpha")).title).toBe("");
		expect(await result).toMatchObject({
			kind: "submit",
			results: [{ id: "q1", question: "", selectedOptions: ["Alpha"] }],
		});
	});
});

describe("guest HTML form race", () => {
	type UiRequest = Extract<CollabFrame, { t: "ui-request" }>["request"];

	/** Answer the next ui-request, asserting its kind; returns the request. */
	async function answer<K extends UiRequest["kind"]>(guest: RawGuest, kind: K, value?: string) {
		const { request } = await guest.until("ui-request");
		if (request.kind !== kind) throw new Error(`expected ${kind}, got ${request.kind}`);
		guest.send({ t: "ui-response", reqId: request.reqId, value });
		return request as Extract<UiRequest, { kind: K }>;
	}

	it("walks the guest through each field and returns its answers as form data", async () => {
		const { controller, guest } = await openAsk();
		const result = controller.showFormDialog(`<form>
			<input type="hidden" name="plan" value="v2">
			<fieldset><legend>Database</legend>
				<label><input type="radio" name="db" value="sqlite"> SQLite</label>
				<label><input type="radio" name="db" value="postgres" checked> Postgres</label>
			</fieldset>
			<fieldset><legend>Extras</legend>
				<label><input type="checkbox" name="extras" value="cache" required> Cache</label>
				<label><input type="checkbox" name="extras" value="queue"> Queue</label>
			</fieldset>
			<label>Workers <input type="number" name="workers" value="3" min="1"></label>
		</form>`);

		expect(await answer(guest, "select", "SQLite")).toMatchObject({
			options: ["SQLite", "Postgres", "Other (type your own)"],
			initialIndex: 1,
		});
		// A required group offers Next before anything is checked: the form flags rules, never blocks.
		expect((await answer(guest, "select", "Queue")).options).toEqual([
			"Cache",
			"Queue",
			"Other (type your own)",
			"Next →",
		]);
		expect((await answer(guest, "select", "Next →")).checkedIndices).toEqual([1]);
		// A value breaking the form's rules is asked again with the reason; sending it again keeps it.
		const workers = await answer(guest, "editor", "0");
		expect(workers).not.toHaveProperty("ask");
		expect(workers.prefill).toBe("3");
		const retry = await answer(guest, "editor", "0");
		expect(retry.prefill).toBe("0");
		expect(retry.title).not.toBe(workers.title);
		expect(await result).toEqual({ data: { plan: "v2", db: "sqlite", extras: ["queue"], workers: 0 } });
	});

	it("takes a guest's Other text as a radio's value and appends it to a checkbox group", async () => {
		const { controller, guest } = await openAsk();
		const result = controller.showFormDialog(`<form>
			<fieldset><legend>Database</legend>
				<label><input type="radio" name="db" value="sqlite"> SQLite</label>
				<label><input type="radio" name="db" value="postgres"> Postgres</label>
			</fieldset>
			<fieldset><legend>Extras</legend>
				<label><input type="checkbox" name="extras" value="cache"> Cache</label>
				<label><input type="checkbox" name="extras" value="queue"> Queue</label>
			</fieldset>
		</form>`);
		// A cancelled Other editor re-shows the options.
		await answer(guest, "select", "Other (type your own)");
		await answer(guest, "editor");
		await answer(guest, "select", "Other (type your own)");
		expect((await answer(guest, "editor", " MySQL 8 ")).title).toBe("Database");
		await answer(guest, "select", "Cache");
		await answer(guest, "select", "Other (type your own)");
		await answer(guest, "editor", "terraform");
		expect((await answer(guest, "select", "Next →")).checkedIndices).toEqual([0, 2]);
		expect(await result).toEqual({ data: { db: "MySQL 8", extras: ["cache", "terraform"] } });
	});

	it("cancels the form when the guest cancels", async () => {
		const { controller, guest } = await openAsk();
		const result = controller.showFormDialog(`<form><label>Name <input name="name"></label></form>`);
		await answer(guest, "editor");
		expect(await result).toBeUndefined();
	});

	it("mirrors the form's HTML source with each request a guest answers", async () => {
		const { controller, guest } = await openAsk();
		const form = `<form>
			<p>Deployed 已检查 and checked the staging box.</p>
			<fieldset><legend>Database</legend>
				<label><input type="radio" name="db" value="sqlite"> SQLite</label>
				<label><input type="radio" name="db" value="postgres"> Postgres</label>
			</fieldset>
			<label>Workers <input type="number" name="workers" value="3"></label>
		</form>`;
		const result = controller.showFormDialog(form);
		const choice = await answer(guest, "select", "SQLite");
		expect(choice.formHtml).toBe(form);
		expect(choice).not.toHaveProperty("cardName");
		expect((await answer(guest, "editor", "3")).formHtml).toBe(form);
		expect(await result).toEqual({ data: { db: "sqlite", workers: 3 } });
	});

	it("marks the one block a request's question was taken from, even when sections open alike", async () => {
		const { controller, guest } = await openAsk();
		const form = `<form>
			<fieldset><legend>Setup</legend><p>Pick one.</p>
				<label><input type="radio" name="a" value="a1"> A1</label>
				<label><input type="radio" name="a" value="a2"> A2</label>
			</fieldset>
			<fieldset><legend>Teardown</legend><p>Pick one.</p>
				<label><input type="radio" name="b" value="b1"> B1</label>
				<label><input type="radio" name="b" value="b2"> B2</label>
			</fieldset>
			<p>Which database?</p>
			<label><input type="radio" name="db" value="sqlite"> SQLite</label>
			<label><input type="radio" name="db" value="postgres"> Postgres</label>
			<label>Workers <input type="number" name="workers" value="3" min="1"></label>
		</form>`;
		const result = controller.showFormDialog(form);
		// Context blocks in order: Setup heading 0, its text 1, Teardown heading 2, its text 3, the loose text 4.
		const first = await answer(guest, "select", "A1");
		expect(first.title).toBe("Pick one.");
		expect(first.questionBlock).toBe(1);
		expect((await answer(guest, "select", "B1")).questionBlock).toBe(3);
		// The question of a group with no label of its own comes from its caption, in its Other editor too.
		const db = await answer(guest, "select", "Other (type your own)");
		expect(db.title).toBe("Which database?");
		expect(db.questionBlock).toBe(4);
		const other = await answer(guest, "editor", "MySQL 8");
		expect(other.title).toBe("Which database?");
		expect(other.questionBlock).toBe(4);
		// A field titled by its own label has no block to hide, on a validation retry either.
		const workers = await answer(guest, "editor", "0");
		expect(workers).not.toHaveProperty("questionBlock");
		const retry = await answer(guest, "editor", "2");
		expect(retry.title).not.toBe(workers.title);
		expect(retry).not.toHaveProperty("questionBlock");
		expect(await result).toEqual({ data: { a: "a1", b: "b1", db: "MySQL 8", workers: 2 } });
	});

	it("marks a fieldset legend that titles the question as its source block", async () => {
		const { controller, guest } = await openAsk();
		const result = controller.showFormDialog(`<form>
			<p>Intro.</p>
			<fieldset><legend>Database</legend>
				<label><input type="radio" name="db" value="sqlite"> SQLite</label>
				<label><input type="radio" name="db" value="postgres"> Postgres</label>
			</fieldset>
		</form>`);
		const request = await answer(guest, "select", "SQLite");
		expect(request.title).toBe("Database");
		expect(request.questionBlock).toBe(1);
		expect(await result).toEqual({ data: { db: "sqlite" } });
	});

	it("identifies each deck card by name when cards share a question", async () => {
		const { controller, guest } = await openAsk();
		const form = `<form><booldeck><card name="fix"><p>Apply this change?</p><pre>- old()</pre></card><card name="docs"><p>Apply this change?</p><pre>+ docs()</pre></card></booldeck></form>`;
		const result = controller.showFormDialog(form);
		const first = await answer(guest, "select", "Yes");
		expect(first.title).toBe("Apply this change?");
		expect(first.formHtml).toBe(form);
		expect(first.cardName).toBe("fix");
		expect(first.questionBlock).toBe(0);
		const second = await answer(guest, "select", "No");
		expect(second.title).toBe("Apply this change?");
		expect(second.formHtml).toBe(form);
		expect(second.cardName).toBe("docs");
		expect(await result).toEqual({ data: { fix: true, docs: false } });
	});

	it("sends no formHtml for a plain ask dialog", async () => {
		const { controller, guest } = await openAsk();
		const result = controller.showAskDialog([{ id: "q1", question: "Proceed?", options: [{ label: "Yes" }] }]);
		const request = await answerSelect(guest, "Yes");
		expect(request).not.toHaveProperty("formHtml");
		expect(request).not.toHaveProperty("cardName");
		expect(request).not.toHaveProperty("questionBlock");
		expect(await result).toMatchObject({ kind: "submit", results: [{ id: "q1", selectedOptions: ["Yes"] }] });
	});

	it("sends no formHtml once the form source is over 64 KiB", async () => {
		const { controller, guest } = await openAsk();
		const form = `<form>
			<p>${"x".repeat(64 * 1024)}</p>
			<fieldset><legend>Database</legend>
				<label><input type="radio" name="db" value="sqlite"> SQLite</label>
				<label><input type="radio" name="db" value="postgres"> Postgres</label>
			</fieldset>
		</form>`;
		const result = controller.showFormDialog(form);
		const request = await answer(guest, "select", "SQLite");
		expect(request.formHtml).toBeUndefined();
		expect(request).not.toHaveProperty("questionBlock");
		expect(await result).toEqual({ data: { db: "sqlite" } });
	});

	it("measures the 64 KiB formHtml cutoff in UTF-8 bytes", async () => {
		const { controller, guest } = await openAsk();
		const form = `<form>
			<p>${"界".repeat(30_000)}</p>
			<fieldset><legend>Database</legend>
				<label><input type="radio" name="db" value="sqlite"> SQLite</label>
				<label><input type="radio" name="db" value="postgres"> Postgres</label>
			</fieldset>
		</form>`;
		expect(form.length).toBeLessThan(64 * 1024);
		expect(Buffer.byteLength(form, "utf8")).toBeGreaterThan(64 * 1024);
		const result = controller.showFormDialog(form);
		expect((await answer(guest, "select", "SQLite")).formHtml).toBeUndefined();
		expect(await result).toEqual({ data: { db: "sqlite" } });
	});
});
