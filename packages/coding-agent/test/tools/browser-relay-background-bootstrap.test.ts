import { expect, it } from "bun:test";
import { type RelaySocket, RelayBridge } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/bridge";
import type {
	RelayRpcRequest,
	RelayToExtMessage,
	TabSnapshot,
} from "@oh-my-pi/pi-coding-agent/tools/browser/relay/protocol";

const PROBE = `${import.meta.dir}/browser-relay-background-probe.ts`;

interface Frame {
	t: string;
	[key: string]: unknown;
}

/** A worker → panel frame as the probe's panel port received it. */
interface PanelFrame {
	kind: string;
	id?: number;
	result?: unknown;
	[key: string]: unknown;
}

interface ProbeReport {
	/** Each native port the worker opened: the host it named and its first frame. */
	linkRequests: Array<{ host: string; first: Frame | undefined }>;
	/** Each native port the worker opened: the host it named and every frame it posted, in order. */
	ports: Array<{ host: string; posted: Frame[] }>;
	/** What the first port carried before the host said `linked`. */
	postedBeforeLinked: Frame[];
	sent: Frame[];
	/** Every frame on the native ports, in order: `out` the worker posted on port `port`, `in` the host said to it. */
	wire: Array<{ port: number; dir: "in" | "out"; message: Frame }>;
	searchCalls: unknown[];
	panelReceived?: PanelFrame[];
	reconnectDelays?: number[];
	portsBeforeAlarm?: number;
	tabMessages?: Array<{ tabId: number; message: Record<string, unknown> }>;
	injected?: Array<{ tabId: number; files: string[] }>;
	filenameHeld?: unknown[];
	filenameSuggested?: unknown[];
}

function runProbe(env: { downloads?: boolean; downloadEvents?: boolean; scenario?: string } = {}): ProbeReport {
	const proc = Bun.spawnSync([process.execPath, PROBE], {
		env: {
			...Bun.env,
			PROBE_DOWNLOADS: env.downloads ? "1" : "0",
			PROBE_DOWNLOAD_EVENTS: env.downloadEvents ? "1" : "0",
			PROBE_SCENARIO: env.scenario ?? "",
		},
	});
	expect(proc.exitCode, proc.stderr.toString()).toBe(0);
	return JSON.parse(proc.stdout.toString());
}

/** The relay replies in the probe's sent frames, after the hello. */
function rpcResults(sent: Frame[]): Frame[] {
	return sent.filter(frame => frame.t === "rpcResult");
}

/** The relay statuses the panel heard, in order. */
function relayStatuses(received: PanelFrame[]): unknown[] {
	return received.flatMap(frame => {
		const event = frame.event as { event?: unknown; status?: unknown } | undefined;
		return frame.kind === "event" && event?.event === "relay" && "status" in event ? [event.status] : [];
	});
}

// Relay checks feed the relay lines the probe's worker posted into a real relay (`replay`). A row builds the relay
// state of an earlier link itself, on its own socket, with the probe's instanceId and browserSession.

/** A relay→extension RPC narrowed to one op, tabIds/title/etc. included. */
type ExtRpc<Op extends RelayRpcRequest["op"]> = { t: "rpc"; id: number } & Extract<RelayRpcRequest, { op: Op }>;

class FakeExtSocket implements RelaySocket {
	readonly messages: RelayToExtMessage[] = [];
	readonly #acked = new Set<number>();
	closed = false;
	send(text: string): void {
		this.messages.push(JSON.parse(text) as RelayToExtMessage);
	}
	close(): void {
		this.closed = true;
	}
	rpcs<Op extends RelayRpcRequest["op"]>(op: Op): Array<ExtRpc<Op>> {
		return this.messages.filter((msg): msg is ExtRpc<Op> => msg.t === "rpc" && msg.op === op);
	}
	/** RPC requests of `op` not yet answered through {@link ack}. */
	pending<Op extends RelayRpcRequest["op"]>(op: Op): Array<ExtRpc<Op>> {
		return this.rpcs(op).filter(msg => !this.#acked.has(msg.id));
	}
	markAcked(id: number): void {
		this.#acked.add(id);
	}
}

/** Downstream puppeteer-side socket capturing bridge emissions. */
class FakeCdpSocket implements RelaySocket {
	readonly messages: Array<Record<string, unknown>> = [];
	send(text: string): void {
		this.messages.push(JSON.parse(text) as Record<string, unknown>);
	}
	close(): void {}
	/** The bridge's reply to client command `id`. */
	reply(id: number): Record<string, unknown> | undefined {
		return this.messages.find(m => m.id === id);
	}
	sessionFor(commandId: number): string | undefined {
		const msg = this.reply(commandId);
		const result = msg && "result" in msg && msg.result && typeof msg.result === "object" ? msg.result : undefined;
		return result && "sessionId" in result && typeof result.sessionId === "string" ? result.sessionId : undefined;
	}
}

/** A message the relay sent a CDP client, as the relay checks read it. */
type CdpMessage = {
	sessionId?: string;
	method?: string;
	params?: { sessionId?: string; targetId?: string; args?: Array<{ value?: unknown }> };
};

function tab(overrides: Partial<TabSnapshot> & { tabId: number }): TabSnapshot {
	return {
		url: "https://example.com/",
		title: "Example",
		active: false,
		discarded: false,
		windowId: 1,
		pinned: false,
		groupId: -1,
		...overrides,
	};
}

/** Answer every unanswered extension RPC of `op` with `ok: true` and `result`. */
function ack(bridge: RelayBridge, socket: FakeExtSocket, op: RelayRpcRequest["op"], result: unknown = {}) {
	for (const rpc of socket.pending(op)) {
		socket.markAcked(rpc.id);
		fromExt(bridge, socket, { t: "rpcResult", id: rpc.id, ok: true, result });
	}
	return flush();
}

/** Drain chained extension RPC, auto-attach, and response continuations without timers. */
async function flush(): Promise<void> {
	for (let i = 0; i < 12; i++) await Promise.resolve();
}

let msgSeq = 100;

/** Sends a client CDP command and returns its id: `message.id`, or a fresh one. */
function sendCdp(bridge: RelayBridge, connId: number, message: { id?: number; [key: string]: unknown }): number {
	const id = message.id ?? ++msgSeq;
	bridge.cdpMessage(connId, JSON.stringify({ ...message, id }));
	return id;
}

/** {@link sendCdp}, resolving with the id once the command's continuations drained. */
async function request(bridge: RelayBridge, connId: number, message: { id?: number; [key: string]: unknown }) {
	const id = sendCdp(bridge, connId, message);
	await flush();
	return id;
}

/** Delivers `message` from the extension on `socket`. */
function fromExt(bridge: RelayBridge, socket: FakeExtSocket, message: object) {
	bridge.extMessage(socket, JSON.stringify(message));
	return flush();
}

/** The relay's page target id of tab `tabId`, as it lists the tab. */
function pageTarget(bridge: RelayBridge, tabId: number): string {
	const listed = bridge.listTargets().find(target => target.id.endsWith(`.${tabId}`));
	if (!listed) throw new Error(`The relay lists no tab ${tabId}`);
	return listed.id;
}

/** Attach to a tab's page target and return the minted page session id. */
async function attachPage(
	bridge: RelayBridge,
	ext: FakeExtSocket,
	cdp: FakeCdpSocket,
	connId: number,
	tabId: number,
): Promise<string> {
	const attachId = sendCdp(bridge, connId, {
		method: "Target.attachToTarget",
		params: { targetId: pageTarget(bridge, tabId), flatten: true },
	});
	await ack(bridge, ext, "attach");
	const sessionId = cdp.sessionFor(attachId);
	if (!sessionId) throw new Error(`attachToTarget for tab ${tabId} did not produce a session`);
	return sessionId;
}

/**
 * The relay lines native port `port` posted on its link `link`, in order: the link-`link` segment, from the host's
 * `link`-th `linked` on that port to its next `linked` or `unlinked`.
 */
function linkLines(report: ProbeReport, port: number, link: number): string[] {
	const lines: string[] = [];
	let links = 0;
	for (const { port: on, dir, message } of report.wire) {
		if (on !== port) continue;
		if (dir === "in") {
			if (links === link && (message.t === "linked" || message.t === "unlinked")) break;
			if (message.t === "linked") links++;
		} else if (links === link && message.t === "relay" && typeof message.line === "string") {
			lines.push(message.line);
		}
	}
	return lines;
}

/** Deliver `lines`, relay lines the probe's worker posted, from extension socket `socket`, each as its own frame. */
async function replay(bridge: RelayBridge, socket: RelaySocket, lines: string[]): Promise<void> {
	for (const line of lines) {
		bridge.extMessage(socket, line);
		await flush();
	}
}

/** Chrome's tabs in the probe's hello scenarios (its `openTabs`), as the relay holds them. */
const PROBE_TABS = [
	tab({ tabId: 4, url: "https://example.com/first", title: "First", active: true }),
	tab({ tabId: 5, url: "https://example.com/second", title: "Second" }),
];

/**
 * Link 1 as the relay knew it, on a socket of its own: the probe's first hello, which names the probe's instance and
 * browser session, listing {@link PROBE_TABS} with tab 5 attached.
 */
async function firstLink(bridge: RelayBridge, report: ProbeReport): Promise<FakeExtSocket> {
	const socket = new FakeExtSocket();
	bridge.extConnected(socket);
	const hello = report.sent.find(frame => frame.t === "hello")!;
	await fromExt(bridge, socket, { ...hello, tabs: PROBE_TABS, attachedTabIds: [5] });
	// The relay brings the switches of an attachment it first hears of to what its sessions want: answer those sends.
	await ack(bridge, socket, "send");
	return socket;
}

const EXTENSION_ID = "a".repeat(32);

it("links the native host with its extension id, says hello only once linked, and advertises its capabilities", () => {
	const { linkRequests, postedBeforeLinked, sent } = runProbe({ downloads: true });
	expect(linkRequests).toEqual([{ host: "sh.omp.browser", first: { t: "link", extensionId: EXTENSION_ID } }]);
	expect(postedBeforeLinked).toEqual([{ t: "link", extensionId: EXTENSION_ID }]);
	expect(sent[0]).toMatchObject({ t: "hello", downloadsProtocol: 2, overlayProtocol: 1, panelProtocol: 1 });
});

it("survives a browser that never exposed chrome.downloads: still links the relay and forwards tab and debugger events", () => {
	const { sent } = runProbe();
	// The degraded hello omits the downloads capability, so the relay tells the agent to reinstall
	// instead of failing lookups with a generic not-found.
	const hello = sent.find(frame => frame.t === "hello");
	expect(hello && "downloadsProtocol" in hello).toBe(false);
	// The tab and debugger listeners register after the downloads block that used to throw.
	expect(sent.find(frame => frame.t === "tabCreated")).toMatchObject({ tab: { tabId: 5 } });
	expect(sent.find(frame => frame.t === "cdpEvent")).toMatchObject({ tabId: 5, method: "Page.loadEventFired" });
});

it("forwards a driven tab's download with the tab that reported it, and never holds Chrome's filename choice unasked", () => {
	const { sent, filenameHeld, filenameSuggested } = runProbe({ downloads: true, downloadEvents: true });
	// No contentSettings API in this browser: the setting is unknown, and nothing throws.
	expect(rpcResults(sent)).toEqual([
		{ t: "rpcResult", id: 1, ok: true, result: { origin: "https://example.com", setting: null, changed: false } },
	]);
	const downloads = sent.filter(frame => frame.t === "download");
	expect(downloads).toEqual([
		{
			t: "download",
			tabId: 5,
			download: expect.objectContaining({ id: 7, state: "in_progress", mime: "application/pdf" }),
		},
		{
			t: "download",
			download: expect.objectContaining({
				id: 7,
				state: "complete",
				filename: "/tmp/report.pdf",
				suggestedFilename: "report.pdf",
				fileSize: 4,
			}),
		},
	]);
	// The listener returned nothing (JSON shows it as null): Chrome names the file itself at once.
	expect(filenameHeld).toEqual([null]);
	expect(filenameSuggested).toEqual([]);
});

it("forwards panel calls to the relay, answers them by id with the tab's page target, and fails them when the relay unlinks", () => {
	const { sent, panelReceived, linkRequests } = runProbe({ scenario: "panel" });
	const calls = sent.filter(frame => frame.t === "call");
	expect(calls.map(frame => frame.call)).toEqual([{ op: "collabHosts" }, { op: "collabLink", instanceId: "host-1" }]);
	const responses = panelReceived!.filter(frame => frame.kind === "response");
	expect(responses.find(frame => frame.id === 1)).toEqual({
		kind: "response",
		id: 1,
		ok: true,
		result: [{ instanceId: "host-1", cwd: "/work" }],
	});
	expect(responses.find(frame => frame.id === 2)).toEqual({
		kind: "response",
		id: 2,
		ok: false,
		error: "omp relay went away",
	});
	// Each request is answered once; the stray callResult answered nothing.
	expect(responses.map(frame => frame.id).sort()).toEqual([1, 2, 3]);
	// The panel hears the relay drop.
	expect(relayStatuses(panelReceived!).at(-1)).toEqual({ connected: false, extensionVersion: undefined });
	// The host relinks by itself; the worker keeps its port.
	expect(linkRequests).toHaveLength(1);
	// The panel gets the relay's own page target id and the tab's CSS viewport.
	const response = panelReceived!.find(frame => frame.kind === "response" && frame.id === 3);
	expect(response).toMatchObject({
		ok: true,
		result: {
			tabId: 5,
			windowId: 1,
			url: "https://example.com/a",
			title: "A",
			groupId: -1,
			viewport: { width: 1024, height: 640 },
		},
	});
	// The probe's tab-info response, shape-checked by the match above.
	const tabInfo = response?.result as { targetId: string };
	const targetId = tabInfo.targetId;
	expect(targetId).toMatch(/^PAGE[\w-]{8}\.5$/);

	// The relay lists the same tab under that id once this worker's hello reaches it.
	const hello = sent.find(frame => frame.t === "hello")!;
	const bridge = new RelayBridge({});
	const ext: RelaySocket = { send() {}, close() {} };
	bridge.extConnected(ext);
	bridge.extMessage(
		ext,
		JSON.stringify({
			...hello,
			tabs: [
				{
					tabId: 5,
					url: "https://example.com/a",
					title: "A",
					active: true,
					discarded: false,
					windowId: 1,
					pinned: false,
					groupId: -1,
				},
			],
		}),
	);
	const cdpMessages: Array<{ id?: number; result?: { targetInfos?: Array<{ targetId: string }> } }> = [];
	const connId = bridge.cdpConnected({
		send(text) {
			cdpMessages.push(JSON.parse(text));
		},
		close() {},
	});
	bridge.cdpMessage(connId, JSON.stringify({ id: 1, method: "Target.getTargets" }));
	const listed = cdpMessages.find(message => message.id === 1)?.result?.targetInfos?.map(info => info.targetId);
	expect(listed).toEqual([targetId]);
});

it("forgets a tab closed after the hello's tab read and before the hello reached the relay", async () => {
	// Link 2's hello read tabs 4 and 5; tab 5 closed before the hello went out, and the worker reported the close first.
	const report = runProbe({ scenario: "r01" });
	const bridge = new RelayBridge({});
	const socket = new FakeExtSocket();
	bridge.extConnected(socket);
	await replay(bridge, socket, linkLines(report, 0, 2));
	const listed = bridge.listTargets().map(target => target.url);
	// The relay took the hello.
	expect(listed).toContain("https://example.com/first");
	expect(listed).not.toContain("https://example.com/second");
});

it("delivers a page event sent before the hello before it retires the session of a tab the hello omits", async () => {
	// On link 2, tab 5 logged and closed before the hello read the tabs: the worker reported both before the hello.
	const report = runProbe({ scenario: "r11" });
	const line = "logged before the page closed";
	const bridge = new RelayBridge({});
	const first = await firstLink(bridge, report);
	const cdp = new FakeCdpSocket();
	const conn = bridge.cdpConnected(cdp);
	await request(bridge, conn, { method: "Target.setDiscoverTargets", params: { discover: true } });
	const target = pageTarget(bridge, 5);
	const session = await attachPage(bridge, first, cdp, conn, 5);
	await request(bridge, conn, { sessionId: session, method: "Runtime.enable" });
	await ack(bridge, first, "send");
	await ack(bridge, first, "send");
	bridge.extClosed(first);
	const second = new FakeExtSocket();
	bridge.extConnected(second);
	await replay(bridge, second, linkLines(report, 0, 2));
	const seen = (cdp.messages as CdpMessage[]).flatMap(message => {
		if (message.sessionId === session && message.method === "Runtime.consoleAPICalled") {
			return message.params?.args?.[0]?.value === line ? ["log"] : [];
		}
		if (message.method === "Target.detachedFromTarget" && message.params?.sessionId === session) {
			return ["session retired"];
		}
		if (message.method === "Target.targetDestroyed" && message.params?.targetId === target) {
			return ["target retired"];
		}
		return [];
	});
	expect(seen).toEqual(["log", "session retired", "target retired"]);
});

it("delivers a frame event before retiring its child session when the parent detaches before the tab read", async () => {
	// On link 2, a frame of tab 5 logged, then Chrome ended the tab's attachment before the hello read the tabs and
	// targets: the worker reported both before the hello, which lists tab 5 unattached.
	const report = runProbe({ scenario: "b5" });
	const line = "frame logged before the parent detached";
	const bridge = new RelayBridge({});
	const first = await firstLink(bridge, report);
	const cdp = new FakeCdpSocket();
	const conn = bridge.cdpConnected(cdp);
	const page = await attachPage(bridge, first, cdp, conn, 5);
	await request(bridge, conn, {
		sessionId: page,
		method: "Target.setAutoAttach",
		params: { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
	});
	await ack(bridge, first, "send");
	await fromExt(bridge, first, {
		t: "cdpEvent",
		tabId: 5,
		method: "Target.attachedToTarget",
		params: { sessionId: "child-1", targetInfo: { targetId: "FRAME1", type: "iframe" } },
	});
	const childAnnounced = (cdp.messages as CdpMessage[]).some(
		message => message.method === "Target.attachedToTarget" && message.params?.sessionId === "child-1",
	);
	if (!childAnnounced) throw new Error("The relay did not announce child-1 to the client");
	await request(bridge, conn, { sessionId: "child-1", method: "Runtime.enable" });
	await ack(bridge, first, "send");
	const second = new FakeExtSocket();
	bridge.extConnected(second);
	await replay(bridge, second, linkLines(report, 0, 2));
	const seen = (cdp.messages as CdpMessage[]).flatMap(message => {
		if (message.sessionId === "child-1" && message.method === "Runtime.consoleAPICalled") {
			return message.params?.args?.[0]?.value === line ? ["log"] : [];
		}
		if (message.method === "Target.detachedFromTarget" && message.params?.sessionId === "child-1") {
			return ["child retired"];
		}
		return [];
	});
	expect(seen).toEqual(["log", "child retired"]);
});

it("drops an RPC's answer once the link epoch it came in on ended", () => {
	const { sent } = runProbe({ scenario: "epoch" });
	expect(sent.filter(frame => frame.t === "hello")).toHaveLength(2);
	expect(rpcResults(sent)).toEqual([{ t: "rpcResult", id: 2, ok: true, result: {} }]);
});

it("reassembles relay lines the host split into chunks", () => {
	const { sent } = runProbe({ scenario: "chunk" });
	expect(rpcResults(sent).sort((a, b) => Number(a.id) - Number(b.id))).toEqual([
		{ t: "rpcResult", id: 1, ok: true, result: {} },
		{ t: "rpcResult", id: 2, ok: true, result: {} },
	]);
});

it("reconnects a lost native port with backoff, reset by a link, and at once on the keepalive alarm", () => {
	const { reconnectDelays, portsBeforeAlarm, linkRequests, panelReceived } = runProbe({ scenario: "reconnect" });
	expect(reconnectDelays).toEqual([1_000, 2_000, 4_000, 8_000, 10_000, 10_000, 1_000]);
	expect(portsBeforeAlarm).toBe(7);
	expect(linkRequests).toHaveLength(8);
	for (const request of linkRequests) expect(request.first).toEqual({ t: "link", extensionId: EXTENSION_ID });
	// Only exits that ended a link reach the panel; reasonless failed reconnects change nothing it shows.
	const linked = { connected: true, extensionVersion: undefined };
	const unlinked = { connected: false, extensionVersion: undefined };
	expect(relayStatuses(panelReceived!)).toEqual([linked, unlinked, linked, unlinked]);
});

it("tells the panel why the browser refused the native host though no link ever opened, until a host links", () => {
	const { panelReceived } = runProbe({ scenario: "refused" });
	const refused = "Access to the native messaging host was disabled by the system administrator.";
	expect(relayStatuses(panelReceived!)).toEqual([
		{ connected: true },
		{ connected: false },
		// The repeated refusal is not news.
		{ connected: false, hostError: refused },
		{ connected: true },
	]);
});

it("injects the overlay for a relay mount, draws input only where mounted, and hides nothing where none runs", () => {
	const { sent, tabMessages, injected } = runProbe({ scenario: "overlay" });
	expect(injected).toEqual([{ tabId: 5, files: ["overlay.js"] }]);
	expect(rpcResults(sent)).toEqual([
		{ t: "rpcResult", id: 1, ok: true, result: {} },
		{ t: "rpcResult", id: 2, ok: true, result: {} },
	]);
	expect(tabMessages!.filter(sent => sent.tabId === 5).map(sent => sent.message)).toEqual([
		{ omp: "overlay", op: "mount" },
		{ omp: "overlay", op: "mount" },
		{ omp: "overlay", op: "input", input: { kind: "move", x: 10, y: 20 } },
	]);
	expect(tabMessages!.filter(sent => sent.tabId === 6).map(sent => sent.message)).toEqual([
		{ omp: "overlay", op: "hide" },
	]);
});
