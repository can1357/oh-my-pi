/**
 * End-to-end contract: a host started with both link variants marks view-link
 * guests read-only in `welcome` and refuses their mutating frames, while
 * full-link guests keep prompt/abort/agent-cmd capability and receive host UI
 * requests. One host over the in-memory relay is shared by every case.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { TempDir } from "@oh-my-pi/pi-utils";
import { defer, hostContext, joinRawGuest, joinWelcomed, RELAY_URL, runDeferred } from "../helpers/tcodingagen21";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

const prompts: { from?: string }[] = [];
const counts = { aborts: 0, resumes: 0 };
let prompted = Promise.withResolvers<{ from?: string }>();
let host: CollabHost;

beforeAll(async () => {
	installInMemoryRelay();
	host = new CollabHost(
		hostContext({
			session: {
				promptCustomMessage: async (message: { details?: { from?: string } }) => {
					prompts.push(message.details ?? {});
					prompted.resolve(message.details ?? {});
				},
				abort: async () => {
					counts.aborts++;
				},
				resume: async () => {
					counts.resumes++;
				},
			},
		}),
	);
	await host.start(RELAY_URL);
});

afterEach(async () => {
	await runDeferred();
	prompts.length = 0;
	counts.aborts = 0;
	counts.resumes = 0;
	prompted = Promise.withResolvers();
});

afterAll(async () => {
	try {
		await host.stop("test done");
	} finally {
		uninstallInMemoryRelay();
	}
});

describe("collab read-only links", () => {
	it.each([
		["a view link", undefined],
		["a forged write token", Buffer.alloc(16, 0xab).toString("base64url")],
	])("welcomes %s guest read-only and refuses its mutating frames", async (_, forged) => {
		expect(host.viewLink).not.toBe(host.link);
		const guest = await joinRawGuest(host.viewLink, { name: "viewer", writeToken: forged });
		expect((await guest.expect("welcome")).readOnly).toBe(true);

		guest.send({ t: "prompt", text: "do something" });
		expect((await guest.expect("error")).message).toContain("read-only");
		for (const frame of [
			{ t: "abort" },
			{ t: "resume" },
			{ t: "deliver-queue" },
			{ t: "agent-cmd", cmd: "kill", agentId: "nope" },
		] as const) {
			guest.send(frame);
			await guest.expect("error");
		}
		expect(prompts).toHaveLength(0);
		expect(counts).toEqual({ aborts: 0, resumes: 0 });
		expect(host.participants.find(p => p.name === "viewer")?.readOnly).toBe(true);
	});

	it("keeps full write capability for guests holding the write token", async () => {
		const guest = await joinRawGuest(host.link, { name: "writer" });
		expect((await guest.expect("welcome")).readOnly).toBeUndefined();
		guest.send({ t: "prompt", text: "real prompt" });
		expect(await prompted.promise).toEqual({ from: "writer" });
		expect(prompts).toHaveLength(1);
		expect(host.participants.find(p => p.name === "writer")?.readOnly).toBeUndefined();
	});

	it("keeps a remotely killed subagent tombstoned", async () => {
		const guest = await joinWelcomed(host.link, { name: "writer-kill" });
		const id = "Remote-Killed-Sub";
		const registry = AgentRegistry.global();
		let aborts = 0;
		const session = {
			abort: async () => {
				aborts++;
			},
			dispose: async () => {},
		} as unknown as AgentSession;
		const ref = registry.register({
			id,
			displayName: "remote kill",
			kind: "sub",
			session,
			sessionFile: "/tmp/Remote-Killed-Sub.jsonl",
			status: "running",
		});
		defer(() => registry.unregister(id, ref));
		const killed = Promise.withResolvers<void>();
		defer(
			registry.onChange(event => {
				if (event.ref === ref && event.type === "status_changed" && event.ref.status === "aborted")
					killed.resolve();
			}),
		);
		guest.send({ t: "agent-cmd", cmd: "kill", agentId: id });
		await killed.promise;
		expect(aborts).toBe(1);
		expect(registry.get(id)).toMatchObject({ status: "aborted", session: null });
	});

	it.each(["advisor", "sub"] as const)("gates %s transcripts requested by a view-link guest", async kind => {
		await using dir = await TempDir.create("@pi-collab-transcript-");
		const id = `transcript-${kind}-${crypto.randomUUID()}`;
		const text = `${JSON.stringify({ type: "message", content: id })}\n`;
		const file = dir.join("session.jsonl");
		await Bun.write(file, text);
		const registry = AgentRegistry.global();
		const ref = registry.register({ id, displayName: id, kind, session: null, sessionFile: file });
		defer(() => registry.unregister(id, ref));

		const guest = await joinWelcomed(host.viewLink, { name: `reader-${kind}` });
		guest.send({ t: "fetch-transcript", reqId: 1, agentId: id, fromByte: 0 });
		const reply = await guest.expect("transcript");
		if (kind === "advisor") {
			expect(reply.text).not.toContain(id);
			expect(reply).toMatchObject({ reqId: 1, text: "", newSize: 0, error: "no transcript available" });
		} else {
			expect(reply).toEqual({ t: "transcript", reqId: 1, text, newSize: Buffer.byteLength(text) });
		}
	});

	it("keeps agents an extension runs elsewhere away from guests", async () => {
		const id = `external-${crypto.randomUUID()}`;
		const reads: number[] = [];
		const steers: string[] = [];
		const registry = AgentRegistry.global();
		const ref = registry.register({
			id,
			displayName: "remote worker",
			kind: "external",
			session: null,
			status: "running",
			external: {
				readTranscript: async fromByte => {
					reads.push(fromByte);
					return { text: "", newSize: fromByte };
				},
				steer: async text => void steers.push(text),
			},
		});
		defer(() => registry.unregister(id, ref));

		const guest = await joinRawGuest(host.link, { name: "writer-external" });
		const welcome = await guest.expect("welcome");
		expect(welcome.agents.map(agent => agent.id)).not.toContain(id);

		for (const cmd of ["chat", "kill", "revive"] as const) {
			guest.send({ t: "agent-cmd", cmd, agentId: id, text: "hello" });
			expect((await guest.expect("error")).message).toBe(`agent ${id}: it runs outside this session`);
		}
		guest.send({ t: "fetch-transcript", reqId: 7, agentId: id, fromByte: 0 });
		expect(await guest.expect("transcript")).toMatchObject({
			reqId: 7,
			text: "",
			error: "no transcript available",
		});
		expect(registry.get(id)?.status).toBe("running");
		expect(steers).toEqual([]);
		expect(reads).toEqual([]);
	});

	it("routes host UI to writers and acknowledges a late or duplicate response only to its sender", async () => {
		const answerer = await joinWelcomed(host.link, { name: "writer-answer" });
		const pending = host.requestGuestUi({ kind: "select", title: "Settle once?", options: ["Yes"] });
		if (!pending) throw new Error("expected writable guest UI request");
		const { request } = await answerer.expect("ui-request");
		expect(request).toMatchObject({ kind: "select", title: "Settle once?", options: ["Yes"] });
		const { reqId } = request;
		answerer.send({ t: "ui-response", reqId, value: "Yes" });
		expect(await pending).toEqual({ kind: "answered", value: "Yes" });
		expect(await answerer.next()).toEqual({ t: "ui-request-end", reqId });

		// A writer reconnecting after settlement never saw the end frame and resends its answer.
		const late = await joinWelcomed(host.link, { name: "writer-late" });
		late.send({ t: "ui-response", reqId, value: "Yes" });
		late.barrier();
		expect(await late.next()).toEqual({ t: "ui-request-end", reqId });
		await late.expect("error");
		answerer.barrier();
		await answerer.expect("error");
	});

	it("retains host UI through a writer disconnect and replays it only to writable guests", async () => {
		const abort = new AbortController();
		defer(() => abort.abort());
		const pending = host.requestGuestUi(
			{ kind: "select", title: "Retained before join?", options: ["Yes"] },
			abort.signal,
		);
		if (!pending) throw new Error("expected retained UI request");

		const viewer = await joinRawGuest(host.viewLink, { name: "retained-viewer" });
		expect((await viewer.expect("welcome")).readOnly).toBe(true);
		// The reply orders after every frame emitted during hello: a leaked ask would precede it.
		viewer.send({ t: "prompt", text: "read-only barrier" });
		await viewer.expect("error");

		const writer = await joinWelcomed(host.link, { name: "retained-writer-first" });
		writer.barrier();
		const request = await writer.expect("ui-request");
		expect(request.request).toMatchObject({ title: "Retained before join?", options: ["Yes"] });
		await writer.expect("error");
		writer.close();

		const replacement = await joinWelcomed(host.link, { name: "retained-writer-replacement" });
		replacement.barrier();
		expect(await replacement.next()).toEqual(request);
		await replacement.expect("error");
		replacement.send({ t: "ui-response", reqId: request.request.reqId, value: "Yes" });
		expect(await pending).toEqual({ kind: "answered", value: "Yes" });
		expect(await replacement.next()).toEqual({ t: "ui-request-end", reqId: request.request.reqId });
	});

	it("rejects a pre-aborted request without consuming a request ID", async () => {
		const aborts = [new AbortController(), new AbortController()];
		const preAborted = new AbortController();
		preAborted.abort();
		const first = host.requestGuestUi({ kind: "editor", title: "First" }, aborts[0]!.signal);
		expect(host.requestGuestUi({ kind: "editor", title: "Rejected" }, preAborted.signal)).toBeNull();
		const second = host.requestGuestUi({ kind: "editor", title: "Second" }, aborts[1]!.signal);
		defer(() => {
			for (const abort of aborts) abort.abort();
			return Promise.all([first, second]);
		});

		const writer = await joinWelcomed(host.link, { name: "pre-abort-writer" });
		writer.barrier();
		const firstFrame = await writer.expect("ui-request");
		const secondFrame = await writer.expect("ui-request");
		expect(secondFrame.request.reqId).toBe(firstFrame.request.reqId + 1);
	});

	it("caps retained host UI at 64 and reuses an aborted slot without consuming an ID", async () => {
		const aborts = Array.from({ length: 65 }, () => new AbortController());
		const pending = aborts.slice(0, 64).map((abort, index) => {
			const request = host.requestGuestUi({ kind: "editor", title: `Pending ${index}` }, abort.signal);
			if (!request) throw new Error(`request ${index} was rejected before the cap`);
			return request;
		});
		defer(() => {
			for (const abort of aborts) abort.abort();
			return Promise.all(pending);
		});
		expect(host.requestGuestUi({ kind: "editor", title: "Overflow" })).toBeNull();
		aborts[0]!.abort();
		expect(await pending[0]).toEqual({ kind: "unavailable" });
		const replacement = host.requestGuestUi({ kind: "editor", title: "Replacement" }, aborts[64]!.signal);
		if (!replacement) throw new Error("expected replacement after releasing one request");
		pending.push(replacement);

		const writer = await joinWelcomed(host.link, { name: "cap-writer" });
		writer.barrier();
		const ids: number[] = [];
		for (let index = 0; index < 64; index++) ids.push((await writer.expect("ui-request")).request.reqId);
		expect(ids).toEqual(Array.from({ length: 64 }, (_, index) => ids[0]! + index));
		await writer.expect("error");
	});
});
