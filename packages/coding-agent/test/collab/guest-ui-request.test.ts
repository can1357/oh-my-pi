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
import { importRoomKey } from "@oh-my-pi/pi-coding-agent/collab/crypto";
import { CollabGuestLink } from "@oh-my-pi/pi-coding-agent/collab/guest";
import { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
import { COLLAB_PROTO, type CollabFrame, parseCollabLink } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import * as registry from "@oh-my-pi/pi-coding-agent/collab/registry";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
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

	const makeAskHostContext = askContext;
	async function nextUiRequest(guest: { nextFrame(): Promise<CollabFrame> }) {
		for (;;) {
			const frame = await guest.nextFrame();
			if (frame.t === "ui-request") return frame;
		}
	}

	/** Raw wire-speaking guest with a configurable hello proto. */
	async function joinRawGuest(
		link: string,
		proto: number,
		capabilities?: string[],
	): Promise<{ socket: CollabSocket; nextFrame(): Promise<CollabFrame> }> {
		const parsed = parseCollabLink(link);
		if ("error" in parsed) throw new Error(parsed.error);
		const writeToken = parsed.writeToken ? Buffer.from(parsed.writeToken).toString("base64url") : undefined;
		const key = await importRoomKey(parsed.key);
		const socket = new CollabSocket({ wsUrl: parsed.wsUrl, role: "guest", key });
		defer(() => socket.close());
		const queue: CollabFrame[] = [];
		const waiters: ((frame: CollabFrame) => void)[] = [];
		// Directed welcome/error/ui frames only: the host's debounced broadcasts
		// (state/agents/entry/event/bus) and the snapshot-chunk train interleave
		// nondeterministically with the frames these tests assert on.
		const filtered: Record<string, true> = {
			state: true,
			agents: true,
			entry: true,
			event: true,
			bus: true,
			"snapshot-chunk": true,
		};
		socket.onFrame = frame => {
			if (filtered[frame.t]) return;
			const waiter = waiters.shift();
			if (waiter) waiter(frame);
			else queue.push(frame);
		};
		socket.onOpen = () => socket.send({ t: "hello", proto, name: `guest-v${proto}`, writeToken, capabilities });
		socket.connect();
		const nextFrame = (): Promise<CollabFrame> => {
			const queued = queue.shift();
			if (queued) return Promise.resolve(queued);
			const { promise, resolve } = Promise.withResolvers<CollabFrame>();
			waiters.push(resolve);
			return promise;
		};
		return { socket, nextFrame };
	}

	for (const earlyGuest of [false, true]) {
		it(`sends booldeck cards as legacy prompts to a capable guest ${earlyGuest ? "already in the room" : "joining later"}`, async () => {
			const ctx = makeAskHostContext();
			const host = await startHost(ctx);
			const controller = new ExtensionUiController(ctx);
			let guest = earlyGuest ? await joinRawGuest(host.link, COLLAB_PROTO, ["form-v2"]) : undefined;
			if (guest && (await guest.nextFrame()).t !== "welcome") throw new Error("expected welcome");
			const result = controller.showFormDialog(`<form>
				<input type="hidden" name="plan" value="v2">
				<booldeck yes="Fix" no="Ignore">
					<card name="first"><p>First?</p></card>
					<card name="second"><p>Second?</p></card>
					<card name="third"><p>Third?</p></card>
				</booldeck>
			</form>`);
			if (!guest) {
				guest = await joinRawGuest(host.link, COLLAB_PROTO, ["form-v2"]);
				if ((await guest.nextFrame()).t !== "welcome") throw new Error("expected welcome");
			}
			for (const [question, value] of [
				["First?", "Fix"],
				["Second?", "Ignore"],
				["Third?", "Skip"],
			] as const) {
				const { request } = await nextUiRequest(guest);
				expect(request.kind).toBe("select");
				if (request.kind !== "select") throw new Error(`expected select, got ${request.kind}`);
				expect(request.title).toContain(question);
				expect(request.options).toEqual(["Fix", "Ignore", "Skip"]);
				guest.socket.send({ t: "ui-response", reqId: request.reqId, value });
			}
			expect(await result).toEqual({ data: { plan: "v2", first: true, second: false } });
		});
	}

	for (const earlyGuest of [false, true]) {
		it(`keeps a disabled-choice form open ${earlyGuest ? "with a capable guest" : "before a guest joins"}`, async () => {
			const ctx = makeAskHostContext();
			const host = new CollabHost(ctx);
			await host.start("ws://localhost:8787");
			ctx.collabHost = host;
			const controller = new ExtensionUiController(ctx);
			try {
				let guest = earlyGuest ? await joinRawGuest(host.link, COLLAB_PROTO, ["form-v2"]) : undefined;
				if (guest && (await guest.nextFrame()).t !== "welcome") throw new Error("expected welcome");
				const result = controller.showFormDialog(
					'<form><label>Choice<select name="choice"><option value="a" disabled>A</option></select></label></form>',
				);
				let settled = false;
				void result.then(() => {
					settled = true;
				});
				const turn = Promise.withResolvers<void>();
				setImmediate(turn.resolve);
				await turn.promise;
				expect(settled).toBe(false);
				if (!guest) {
					guest = await joinRawGuest(host.link, COLLAB_PROTO, ["form-v2"]);
					if ((await guest.nextFrame()).t !== "welcome") throw new Error("expected welcome");
				}
				const whole = await nextUiRequest(guest);
				expect(whole.request.kind).toBe("form");
				expect(settled).toBe(false);
				guest.socket.send({ t: "ui-response", reqId: whole.request.reqId, value: { fields: [{ checked: [] }] } });
				expect(await result).toEqual({ data: {} });
				guest.socket.close();
			} finally {
				await host.stop("test done");
			}
		});
	}

	for (const winner of ["whole", "legacy", "cancel", "whole-cancel"] as const) {
		it(`races capable and legacy guests and dismisses the loser when ${winner} wins`, async () => {
			const ctx = makeAskHostContext();
			const host = new CollabHost(ctx);
			let hostSocket: CollabSocket | undefined;
			const connect = CollabSocket.prototype.connect;
			const capture = spyOn(CollabSocket.prototype, "connect").mockImplementation(function (this: CollabSocket) {
				hostSocket = this;
				return connect.call(this);
			});
			try {
				await host.start("ws://localhost:8787");
			} finally {
				capture.mockRestore();
			}
			if (!hostSocket) throw new Error("host socket missing");
			ctx.collabHost = host;
			const controller = new ExtensionUiController(ctx);
			try {
				const capable = await joinRawGuest(host.link, COLLAB_PROTO, ["form-v2"]);
				if ((await capable.nextFrame()).t !== "welcome") throw new Error("expected welcome");
				const result = controller.showFormDialog('<form><label>Name<input name="name" required></label></form>');
				const whole = await nextUiRequest(capable);
				expect(whole.request.kind).toBe("form");
				const legacy = await joinRawGuest(host.link, COLLAB_PROTO);
				if ((await legacy.nextFrame()).t !== "welcome") throw new Error("expected welcome");
				const field = await nextUiRequest(legacy);
				expect(field.request.kind).toBe("editor");
				hostSocket.send({ t: "error", message: "mixed-form-barrier" });
				for (;;) {
					const frame = await capable.nextFrame();
					if (frame.t === "error" && frame.message === "mixed-form-barrier") break;
					expect(frame.t).not.toBe("ui-request");
				}
				if (winner === "whole" || winner === "whole-cancel") {
					capable.socket.send({
						t: "ui-response",
						reqId: whole.request.reqId,
						value: winner === "whole-cancel" ? undefined : { fields: ["Ada"] },
					});
				} else {
					legacy.socket.send({
						t: "ui-response",
						reqId: field.request.reqId,
						value: winner === "cancel" ? undefined : "Grace",
					});
				}
				expect(await result).toEqual(
					winner === "cancel" || winner === "whole-cancel"
						? undefined
						: { data: { name: winner === "whole" ? "Ada" : "Grace" } },
				);
				const loser = winner === "whole" || winner === "whole-cancel" ? legacy : capable;
				const reqId = winner === "whole" || winner === "whole-cancel" ? field.request.reqId : whole.request.reqId;
				for (;;) {
					const frame = await loser.nextFrame();
					if (frame.t === "ui-request-end" && frame.reqId === reqId) break;
				}
				capable.socket.close();
				legacy.socket.close();
			} finally {
				await host.stop("test done");
			}
		});
	}

	it("lets a late capable guest join an oversized form's existing field flow", async () => {
		const ctx = makeAskHostContext();
		const statuses: string[] = [];
		ctx.showStatus = message => statuses.push(message);
		const host = new CollabHost(ctx);
		await host.start("ws://localhost:8787");
		ctx.collabHost = host;
		const controller = new ExtensionUiController(ctx);
		try {
			const legacy = await joinRawGuest(host.link, COLLAB_PROTO);
			if ((await legacy.nextFrame()).t !== "welcome") throw new Error("expected welcome");
			const result = controller.showFormDialog(
				`<form><img src="data:image/png;base64,${"A".repeat(1024 * 1024)}"><label>Name<input name="name"></label><label>City<input name="city"></label></form>`,
			);
			const first = await nextUiRequest(legacy);
			expect(first.request.kind).toBe("editor");
			const capable = await joinRawGuest(host.link, COLLAB_PROTO, ["form-v2"]);
			if ((await capable.nextFrame()).t !== "welcome") throw new Error("expected welcome");
			const mirrored = await nextUiRequest(capable);
			expect(mirrored.request).toEqual(first.request);
			expect(statuses).toContain("Collab form is too large to send as a whole");
			legacy.socket.send({ t: "ui-response", reqId: first.request.reqId, value: "Ada" });
			const second = await nextUiRequest(capable);
			expect(second.request.kind).toBe("editor");
			expect(second.request.reqId).not.toBe(first.request.reqId);
			capable.socket.send({ t: "ui-response", reqId: second.request.reqId, value: "London" });
			expect(await result).toEqual({ data: { name: "Ada", city: "London" } });
			legacy.socket.close();
			capable.socket.close();
		} finally {
			await host.stop("test done");
		}
	});

	it("allows the whole form to win while a legacy guest is on the second field", async () => {
		const ctx = makeAskHostContext();
		const host = new CollabHost(ctx);
		await host.start("ws://localhost:8787");
		ctx.collabHost = host;
		const controller = new ExtensionUiController(ctx);
		try {
			const capable = await joinRawGuest(host.link, COLLAB_PROTO, ["form-v2"]);
			const legacy = await joinRawGuest(host.link, COLLAB_PROTO);
			if ((await capable.nextFrame()).t !== "welcome" || (await legacy.nextFrame()).t !== "welcome")
				throw new Error("expected welcome");
			const result = controller.showFormDialog(
				'<form><label>Name<input name="name"></label><label>City<input name="city"></label></form>',
			);
			const whole = await nextUiRequest(capable);
			const first = await nextUiRequest(legacy);
			legacy.socket.send({ t: "ui-response", reqId: first.request.reqId, value: "Grace" });
			const second = await nextUiRequest(legacy);
			expect(second.request.kind).toBe("editor");
			capable.socket.send({ t: "ui-response", reqId: whole.request.reqId, value: { fields: ["Ada", "London"] } });
			expect(await result).toEqual({ data: { name: "Ada", city: "London" } });
			for (;;) {
				const frame = await legacy.nextFrame();
				if (frame.t === "ui-request-end" && frame.reqId === second.request.reqId) break;
			}
			legacy.socket.close();
			capable.socket.close();
		} finally {
			await host.stop("test done");
		}
	});

	it("dismisses both guest presentations when the form is aborted", async () => {
		const ctx = makeAskHostContext();
		const host = new CollabHost(ctx);
		await host.start("ws://localhost:8787");
		ctx.collabHost = host;
		const controller = new ExtensionUiController(ctx);
		const abort = new AbortController();
		try {
			const capable = await joinRawGuest(host.link, COLLAB_PROTO, ["form-v2"]);
			const legacy = await joinRawGuest(host.link, COLLAB_PROTO);
			if ((await capable.nextFrame()).t !== "welcome" || (await legacy.nextFrame()).t !== "welcome")
				throw new Error("expected welcome");
			const result = controller.showFormDialog('<form><label>Name<input name="name"></label></form>', {
				signal: abort.signal,
			});
			const whole = await nextUiRequest(capable);
			const field = await nextUiRequest(legacy);
			expect(whole.request.kind).toBe("form");
			expect(field.request.kind).toBe("editor");
			abort.abort();
			expect(await result).toBeUndefined();
			for (const [guest, reqId] of [
				[capable, whole.request.reqId],
				[legacy, field.request.reqId],
			] as const) {
				for (;;) {
					const frame = await guest.nextFrame();
					if (frame.t === "ui-request-end" && frame.reqId === reqId) break;
				}
			}
			capable.socket.close();
			legacy.socket.close();
		} finally {
			abort.abort();
			await host.stop("test done");
		}
	});

	it("dismisses only the guest whose invalid whole-form retry is refused", async () => {
		const ctx = makeAskHostContext();
		const host = new CollabHost(ctx);
		let hostSocket: CollabSocket | undefined;
		const connect = CollabSocket.prototype.connect;
		const capture = spyOn(CollabSocket.prototype, "connect").mockImplementation(function (this: CollabSocket) {
			hostSocket = this;
			return connect.call(this);
		});
		try {
			await host.start("ws://localhost:8787");
		} finally {
			capture.mockRestore();
		}
		if (!hostSocket) throw new Error("host socket missing");
		ctx.collabHost = host;
		const controller = new ExtensionUiController(ctx);
		const realSend = hostSocket.send.bind(hostSocket);
		const send = spyOn(hostSocket, "send");
		try {
			const first = await joinRawGuest(host.link, COLLAB_PROTO, ["form-v2"]);
			if ((await first.nextFrame()).t !== "welcome") throw new Error("expected welcome");
			const second = await joinRawGuest(host.link, COLLAB_PROTO, ["form-v2"]);
			if ((await second.nextFrame()).t !== "welcome") throw new Error("expected welcome");
			const result = controller.showFormDialog('<form><label>Name<input name="name" required></label></form>');
			const firstForm = await nextUiRequest(first);
			const secondForm = await nextUiRequest(second);
			const firstPeer = send.mock.calls.find(
				([encoded]) => {
					const frame: CollabFrame = typeof encoded === "string" ? JSON.parse(encoded) : encoded;
					return frame.t === "ui-request" && frame.request.reqId === firstForm.request.reqId;
				},
			)?.[1];
			if (firstPeer === undefined) throw new Error("form recipient missing");
			send.mockImplementation((frame, peer) => {
				if (peer === firstPeer && (typeof frame === "string" ? JSON.parse(frame) : frame).t === "ui-request") return false;
				return realSend(frame, peer);
			});
			first.socket.send({ t: "ui-response", reqId: firstForm.request.reqId, value: { fields: [""] } });
			for (;;) {
				const frame = await first.nextFrame();
				if (frame.t === "ui-request-end" && frame.reqId === firstForm.request.reqId) break;
			}
			hostSocket.send({ t: "error", message: "retry-barrier" });
			for (;;) {
				const frame = await second.nextFrame();
				if (frame.t === "error" && frame.message === "retry-barrier") break;
				expect(frame.t === "ui-request-end" && frame.reqId === secondForm.request.reqId).toBe(false);
			}
			second.socket.send({ t: "ui-response", reqId: secondForm.request.reqId, value: { fields: ["Ada"] } });
			expect(await result).toEqual({ data: { name: "Ada" } });
			first.socket.close();
			second.socket.close();
		} finally {
			send.mockRestore();
			await host.stop("test done");
		}
	});

	it("sends one complete form and rejects an invalid guest answer", async () => {
		const ctx = makeAskHostContext();
		const host = new CollabHost(ctx);
		await host.start("ws://localhost:8787");
		ctx.collabHost = host;
		const controller = new ExtensionUiController(ctx);
		try {
			const guest = await joinRawGuest(host.link, COLLAB_PROTO, ["form-v2"]);
			const welcome = await guest.nextFrame();
			if (welcome.t !== "welcome") throw new Error(`expected welcome, got ${welcome.t}`);
			const html = `<form><p>Choose a database.</p>
				<label><input type="radio" name="db" value="sqlite" checked required>SQLite</label>
				<label><input type="radio" name="db" value="pg">Postgres</label>
				<label>Workers <input type="number" name="workers" min="1" required></label>
				<input type="hidden" name="plan" value="v2">
				<input name="note" required minlength="3"><input name="note"></form>`;
			const result = controller.showFormDialog(html);
			const request = await nextUiRequest(guest);
			expect(request.request).toMatchObject({ kind: "form", html });
			guest.socket.send({
				t: "ui-response",
				reqId: request.request.reqId,
				value: { fields: [{ checked: [1] }, "0", "valid", "last"] },
			});
			guest.socket.send({
				t: "ui-response",
				reqId: request.request.reqId,
				value: { fields: [{ checked: [1] }, "3", "", "last"] },
			});
			guest.socket.send({
				t: "ui-response",
				reqId: request.request.reqId,
				value: { fields: [{ checked: [1] }, "3", "valid", "last"] },
			});
			expect(await result).toEqual({ data: { plan: "v2", db: "pg", workers: 3, note: "last" } });
			guest.socket.close();
		} finally {
			await host.stop("test done");
		}
	});

	it("offers the complete form to a capable guest joining after the ask", async () => {
		const ctx = makeAskHostContext();
		const host = new CollabHost(ctx);
		await host.start("ws://localhost:8787");
		ctx.collabHost = host;
		const controller = new ExtensionUiController(ctx);
		try {
			const html = '<form><p>Context before joining</p><label>Name<input name="name" required></label></form>';
			const result = controller.showFormDialog(html);
			const guest = await joinRawGuest(host.link, COLLAB_PROTO, ["form-v2"]);
			const welcome = await guest.nextFrame();
			if (welcome.t !== "welcome") throw new Error(`expected welcome, got ${welcome.t}`);
			const request = await nextUiRequest(guest);
			expect(request.request).toMatchObject({ kind: "form", html });
			guest.socket.send({ t: "ui-response", reqId: request.request.reqId, value: { fields: ["Ada"] } });
			expect(await result).toEqual({ data: { name: "Ada" } });
			guest.socket.close();
		} finally {
			await host.stop("test done");
		}
	});

	it("keeps large forms available to a legacy guest joining after the ask", async () => {
		const ctx = makeAskHostContext();
		const statuses: string[] = [];
		ctx.showStatus = message => statuses.push(message);
		const host = new CollabHost(ctx);
		await host.start("ws://localhost:8787");
		ctx.collabHost = host;
		const controller = new ExtensionUiController(ctx);
		try {
			const result = controller.showFormDialog(
				`<form><img src="data:image/png;base64,${"A".repeat(1024 * 1024)}"><label>Name<input name="name"></label></form>`,
			);
			const guest = await joinRawGuest(host.link, COLLAB_PROTO);
			const welcome = await guest.nextFrame();
			if (welcome.t !== "welcome") throw new Error(`expected welcome, got ${welcome.t}`);
			const request = await nextUiRequest(guest);
			expect(request.request.kind).toBe("editor");
			expect(statuses).not.toContain("Collab form is too large to send as a whole");
			guest.socket.send({ t: "ui-response", reqId: request.request.reqId, value: "Ada" });
			expect(await result).toEqual({ data: { name: "Ada" } });
			guest.socket.close();
		} finally {
			await host.stop("test done");
		}
	});

	it("walks a v1 form guest through each field and returns its answers", async () => {
		const ctx = askContext();
		const host = await startHost(ctx);
		const controller = new ExtensionUiController(ctx);
		const guest = await joinRawGuest(host.link, COLLAB_PROTO, ["form"]);
		if ((await guest.nextFrame()).t !== "welcome") throw new Error("expected welcome");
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
		const answer = async (kind: "select" | "editor", value: string) => {
			const { request } = await nextUiRequest(guest);
			if (request.kind !== kind) throw new Error(`expected ${kind}, got ${request.kind}`);
			guest.socket.send({ t: "ui-response", reqId: request.reqId, value });
			return request;
		};
		expect(await answer("select", "SQLite")).toMatchObject({
			options: ["SQLite", "Postgres", "Other (type your own)"],
			initialIndex: 1,
		});
		expect(await answer("select", "Queue")).toMatchObject({
			options: ["Cache", "Queue", "Other (type your own)", "Next →"],
		});
		expect(await answer("select", "Next →")).toMatchObject({ checkedIndices: [1] });
		const workers = await answer("editor", "0");
		expect(workers).toMatchObject({ prefill: "3" });
		const retry = await answer("editor", "0");
		expect(retry).toMatchObject({ prefill: "0" });
		expect(retry.title).not.toBe(workers.title);
		expect(await result).toEqual({ data: { plan: "v2", db: "sqlite", extras: ["queue"], workers: 0 } });
	});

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
});
