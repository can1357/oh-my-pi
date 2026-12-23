/**
 * Contract: a full-link guest that asks for `control` in `hello` gets it granted in `welcome` and can list
 * the models, thinking levels and commands through the session's own methods; a view-link guest is never
 * granted it and its requests are refused.
 */
import { afterEach, expect, it, spyOn, vi } from "bun:test";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { MAX_REPLICATED_PAYLOAD_BYTES } from "@oh-my-pi/pi-coding-agent/collab/replication-shrink";
import {
	type CollabControlOp,
	type CollabControlResult,
	type CollabFrame,
} from "@oh-my-pi/pi-coding-agent/collab/protocol";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { createTestSession, disposeTestSessions } from "../helpers/t-agent-session-7";
import { cleanupCollab, emptySnapshot, startHost } from "../helpers/ucodingagen12";
import { joinAsking } from "./helpers/capability-guest";
import { FakeWebSocket, installInMemoryRelay } from "./helpers/in-memory-relay";
import { instrumentRelay, makeHostContext, waitFor } from "./helpers/throttled-host";

afterEach(async () => {
	vi.restoreAllMocks();
	await cleanupCollab();
	await disposeTestSessions();
});

/** A host mirroring a real `AgentSession` over a mock model. */
function controlHost(responses: (() => Promise<MockResponse>)[] = [], config?: Partial<AgentSessionConfig>) {
	const { session } = createTestSession({ responses, config });
	const ctx = makeHostContext(emptySnapshot(), { notices: [], participantCounts: [] });
	Object.assign(ctx, { session });
	return { ctx, session };
}

/** The result of a successful reply, or a failure naming the error. */
function resultOf(reply: CollabFrame | undefined): CollabControlResult {
	if (reply?.t !== "control-reply") throw new Error("not a control reply");
	if (!reply.ok) throw new Error(`control failed: ${reply.error}`);
	return reply.result;
}

it("grants control to a writer that asks, never to a view link, and refuses ungranted requests", async () => {
	installInMemoryRelay();
	const { ctx } = controlHost();
	const host = await startHost(ctx);
	expect((await joinAsking(host, true, ["control", "form-v2"])).capabilities).toEqual(["control"]);
	expect((await joinAsking(host, true)).capabilities).toBeUndefined();
	expect((await joinAsking(host, true, ["form-v2"])).capabilities).toBeUndefined();

	const viewer = await joinAsking(host, false, ["control"]);
	expect(viewer.capabilities).toBeUndefined();
	expect(await viewer.control({ kind: "list-models" })).toEqual({
		t: "control-reply",
		reqId: 1,
		ok: false,
		error: "control is disabled on a read-only link",
	});

	expect(await (await joinAsking(host, true)).control({ kind: "list-models" })).toEqual({
		t: "control-reply",
		reqId: 1,
		ok: false,
		error: "control was not granted to this guest",
	});
});

it("lists the available models slimmed to the collab shape, with the current one", async () => {
	installInMemoryRelay();
	const { ctx, session } = controlHost();
	const guest = await joinAsking(await startHost(ctx), true, ["control"]);
	const listed = resultOf(await guest.control({ kind: "list-models" }));
	if (listed.kind !== "list-models") throw new Error("wrong result kind");
	expect(listed.current).toEqual({ provider: session.model?.provider ?? "", id: session.model?.id ?? "" });
	expect(listed.models).toEqual(
		session.getAvailableModels().map(model => ({
			provider: model.provider,
			id: model.id,
			name: model.name,
			reasoning: model.reasoning,
			...(model.contextWindow !== null ? { contextWindow: model.contextWindow } : {}),
		})),
	);
});

it("lists the thinking selectors omp's /effort offers, auto included, and marks the configured one current", async () => {
	installInMemoryRelay();
	const { ctx, session } = controlHost();
	const guest = await joinAsking(await startHost(ctx), true, ["control"]);

	const initial = resultOf(await guest.control({ kind: "list-thinking-levels" }));
	if (initial.kind !== "list-thinking-levels") throw new Error("wrong result kind");
	expect(initial.levels).toEqual(session.getAvailableEffortSelectors());
	expect(initial.levels.slice(0, 2)).toEqual(["off", "auto"]);

	session.setThinkingLevel("auto");
	expect(session.configuredThinkingLevel()).toBe("auto");
	// The effective level is a concrete effort while auto is on; the picker must still be told it is `auto`.
	expect(session.thinkingLevel).not.toBe("auto");
	const auto = resultOf(await guest.control({ kind: "list-thinking-levels" }));
	if (auto.kind !== "list-thinking-levels") throw new Error("wrong result kind");
	expect(auto.current).toBe("auto");

	session.setThinkingLevel(Effort.Low);
	const low = resultOf(await guest.control({ kind: "list-thinking-levels" }));
	if (low.kind !== "list-thinking-levels") throw new Error("wrong result kind");
	expect(low.current).toBe("low");
});

it("offers only the thinking selectors under the session's effort ceiling", async () => {
	installInMemoryRelay();
	const { ctx, session } = controlHost([], { thinkingLevelCeiling: Effort.Low });
	const guest = await joinAsking(await startHost(ctx), true, ["control"]);
	const top = session.getAvailableThinkingLevels().at(-1);
	if (!top || top === Effort.Low) throw new Error("the model has no effort above the ceiling");
	const listed = resultOf(await guest.control({ kind: "list-thinking-levels" }));
	if (listed.kind !== "list-thinking-levels") throw new Error("wrong result kind");
	expect(listed.levels).toEqual(session.getAvailableEffortSelectors());
	expect(listed.levels).toContain("low");
	expect(listed.levels).not.toContain(top);
});

it("lists the slash commands available on the host", async () => {
	installInMemoryRelay();
	const { ctx } = controlHost();
	const guest = await joinAsking(await startHost(ctx), true, ["control"]);
	const result = resultOf(await guest.control({ kind: "list-commands" }));
	if (result.kind !== "list-commands") throw new Error("wrong result kind");
	const rename = result.commands.find(command => command.name === "rename");
	expect(rename).toMatchObject({ name: "rename", source: "builtin" });
});

it("lists the session's slash commands without replacing its explicit table", async () => {
	installInMemoryRelay();
	const explicit = [{ name: "host-only", description: "Kept by the host", content: "body", source: "test" }];
	const { ctx, session } = controlHost([], { slashCommands: explicit });
	const guest = await joinAsking(await startHost(ctx), true, ["control"]);
	const result = resultOf(await guest.control({ kind: "list-commands" }));
	if (result.kind !== "list-commands") throw new Error("wrong result kind");
	expect(result.commands.find(command => command.name === "host-only")).toMatchObject({
		name: "host-only",
		description: "Kept by the host",
		source: "file",
	});
	expect(session.slashCommands).toEqual(explicit);
});

it("does no inventory work for a request whose peer left while discovery was pending, and answers no replacement", async () => {
	const relay = installInMemoryRelay();
	const probe = instrumentRelay(relay, { throttle: false });
	const { ctx, session } = controlHost();
	const host = await startHost(ctx);
	const writer = await joinAsking(host, true, ["control"]);
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	spyOn(session.modelRegistry, "awaitBackgroundRefresh").mockImplementation(async () => {
		reached.resolve();
		await release.promise;
	});
	const inventory = spyOn(session, "getAvailableModels");
	writer.socket.send({ t: "control", reqId: 7, op: { kind: "list-models" } });
	await reached.promise;

	// The uplink drops: the relay destroys the room and reissues peer ids from 1.
	probe.hostSocket().close();
	writer.socket.close();
	await waitFor(() => probe.hostSocket().readyState === FakeWebSocket.OPEN, "host never reconnected", 8_000);

	const beforeReplacement = probe.targets.length;
	const replacement = await joinAsking(host, false, ["control"]);
	expect(probe.targets.slice(beforeReplacement)).toContain(1);
	expect(replacement.capabilities).toBeUndefined();
	release.resolve();
	// A later refusal from the host flushes its send queue, so a leaked reply would have arrived before it.
	const refused = await replacement.control({ kind: "list-models" });
	expect(refused).toMatchObject({ ok: false, error: "control is disabled on a read-only link" });
	expect(replacement.frames.filter(frame => frame.t === "control-reply" && frame.reqId === 7)).toEqual([]);
	expect(inventory).not.toHaveBeenCalled();
}, 30_000);

it("shares one registry continuation between concurrent list-models requests and builds an inventory per live request", async () => {
	installInMemoryRelay();
	const { ctx, session } = controlHost();
	const guest = await joinAsking(await startHost(ctx), true, ["control"]);
	const release = Promise.withResolvers<void>();
	const refresh = spyOn(session.modelRegistry, "awaitBackgroundRefresh").mockImplementation(() => release.promise);
	const inventory = spyOn(session, "getAvailableModels");
	const count = 5;
	for (let reqId = 1; reqId <= count; reqId++) guest.socket.send({ t: "control", reqId, op: { kind: "list-models" } });
	await waitFor(() => refresh.mock.calls.length > 0, "list-models never waited on discovery");
	await Bun.sleep(50);
	expect(refresh).toHaveBeenCalledTimes(1);
	expect(inventory).not.toHaveBeenCalled();
	release.resolve();
	await waitFor(
		() => guest.frames.filter(frame => frame.t === "control-reply").length === count,
		"not every list-models request was answered",
	);
	expect(guest.frames.filter(frame => frame.t === "control-reply" && frame.ok)).toHaveLength(count);
	expect(inventory).toHaveBeenCalledTimes(count);
});

it("refuses a result over the frame ceiling with a correlated error and keeps the host uplink", async () => {
	const relay = installInMemoryRelay();
	const probe = instrumentRelay(relay, { throttle: false });
	const sizes: number[] = [];
	const forward = relay.forward.bind(relay);
	relay.forward = (from, bytes) => {
		if (from.role === "host") sizes.push(bytes.byteLength);
		forward(from, bytes);
	};
	const huge = Array.from({ length: 4 }, (_, index) => ({
		name: `bulk-${index}`,
		description: "d".repeat(MAX_REPLICATED_PAYLOAD_BYTES / 2),
		content: "body",
		source: "test",
	}));
	const { ctx } = controlHost([], { slashCommands: huge });
	const guest = await joinAsking(await startHost(ctx), true, ["control"]);
	sizes.length = 0;
	const reply = await guest.control({ kind: "list-commands" });
	expect(reply).toMatchObject({
		t: "control-reply",
		reqId: 1,
		ok: false,
		error: expect.stringContaining("too large"),
	});
	expect(Math.max(...sizes)).toBeLessThan(MAX_REPLICATED_PAYLOAD_BYTES);
	expect(probe.hostSocket().readyState).toBe(FakeWebSocket.OPEN);
	// The guest and the host keep working after the refusal.
	expect(resultOf(await guest.control({ kind: "list-thinking-levels" })).kind).toBe("list-thinking-levels");
});

it("answers a request whose handler throws synchronously with an error for its reqId", async () => {
	installInMemoryRelay();
	const { ctx, session } = controlHost();
	const guest = await joinAsking(await startHost(ctx), true, ["control"]);
	spyOn(session, "getAvailableEffortSelectors").mockImplementation(() => {
		throw new Error("selectors unavailable");
	});
	expect(await guest.control({ kind: "list-thinking-levels" })).toEqual({
		t: "control-reply",
		reqId: 1,
		ok: false,
		error: "selectors unavailable",
	});
});

it("refuses malformed and unknown ops, telling a client the host predates an unknown one", async () => {
	installInMemoryRelay();
	const { ctx } = controlHost();
	const guest = await joinAsking(await startHost(ctx), true, ["control"]);
	expect(await guest.control({ kind: "a-later-op" } as unknown as CollabControlOp)).toMatchObject({
		t: "control-reply",
		ok: false,
		error: expect.stringContaining("unknown control op"),
	});
	expect(await guest.control(null as unknown as CollabControlOp)).toMatchObject({
		t: "control-reply",
		ok: false,
		error: "control op must be an object",
	});
});

it("answers read-only ops while the host is still starting up", async () => {
	installInMemoryRelay();
	const { ctx } = controlHost();
	const guest = await joinAsking(await startHost(ctx, { guestActionsReady: () => false }), true, ["control"]);
	const ops: CollabControlOp[] = [
		{ kind: "list-models" },
		{ kind: "list-thinking-levels" },
		{ kind: "list-commands" },
	];
	for (const op of ops) {
		const result = resultOf(await guest.control(op));
		expect(result.kind).toBe(op.kind);
	}
});
