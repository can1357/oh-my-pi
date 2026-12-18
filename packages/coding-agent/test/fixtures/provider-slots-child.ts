/**
 * Child process for the provider-slots integration tests: a real `bun`
 * subprocess that shares one provider lane with its siblings through a real
 * daemon (see test/daemon/provider-slots-integration.test.ts).
 *
 * One child plays one agent process: it builds the session settings its mode
 * asks for (main session, or a subagent session via the task executor's
 * isolated settings), wraps them in the settings-aware stream function every
 * request the session drives goes through, and dispatches mock-model requests
 * whose transport parks until the parent releases it — the slot is held from
 * the moment the handler enters until the reply is read to its end.
 *
 * argv: <role> <gateDir>. Environment:
 *   SLOTS_PROVIDER    provider id backing the lane (default "ptest")
 *   SLOTS_LIMIT       per-provider in-flight limit (default 1)
 *   SLOTS_MODE        main | subagent — the session settings to build
 *   SLOTS_PRIORITIES  comma list of explicit per-request requestPriority values
 *   SLOTS_COUNT       requests to fire (defaults to the priorities list length, else 1)
 *
 * stdin lines (parent-driven sequencing): `go [<i>]`, `release [<i>]`, `abort`.
 * Markers under the gate dir: `<role>.up` once ready, then per request `<i>`:
 * `.sent` dispatched, `.enqueued` the daemon processed its acquire line (a
 * barrier acquire on a private lane answers after it, and the unit handles a
 * tunnel's lines in order — its grant is the server-side acknowledgment),
 * `.start` transport entered (slot granted), `.done` completed, `.abort` ended
 * aborted, `.error` failed (message as content). Exits 0 once every request
 * settled, 1 if any failed or any request never settled before the deadline —
 * an unfinished request fails the fixture, never the assertions that follow it.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { closeDaemonClient } from "../../src/daemon/client";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { configureProviderSlotBroker, __providerInFlightForTesting } from "@oh-my-pi/pi-ai/stream";
import type { Context } from "@oh-my-pi/pi-ai/types";
import { Settings } from "../../src/config/settings";
import { createSubagentSettings } from "../../src/task/executor";
import { createSettingsAwareStreamFn } from "../../src/session/settings-stream-fn";

const [role, gateDir] = process.argv.slice(2);
if (!role || !gateDir) throw new Error("usage: provider-slots-child.ts <role> <gateDir>");

const provider = process.env.SLOTS_PROVIDER ?? "ptest";
const limit = Number(process.env.SLOTS_LIMIT ?? 1) || 1;
const mode = process.env.SLOTS_MODE ?? "main";
const priorities = (process.env.SLOTS_PRIORITIES ?? "")
	.split(",")
	.map(part => part.trim())
	.filter(part => part !== "")
	.map(Number);
const count = Number(process.env.SLOTS_COUNT ?? (priorities.length > 0 ? priorities.length : 1)) || 1;

const marker = (name: string): string => path.join(gateDir, `${role}.${name}`);
const write = (name: string): void => {
	fs.mkdirSync(gateDir, { recursive: true });
	fs.writeFileSync(marker(name), `${Date.now()}\n`);
};

// The session this child plays: a main session (priority 1 by default) or a
// spawned subagent session (createSubagentSettings pins priority 0 while
// providers.prioritizeForegroundRequests is on — enabled here, since these
// children exist to exercise the prioritized scheduling).
const settings =
	mode === "subagent"
		? createSubagentSettings(Settings.isolated({ "providers.prioritizeForegroundRequests": true }))
		: Settings.isolated();
const streamFn = createSettingsAwareStreamFn(settings);

registerMockApi();
const context: Context = { systemPrompt: [], messages: [{ role: "user", content: "hi", timestamp: 0 }] };
/** Request i's transport parks on its gate; `release <i>` (or `release`) opens it. */
const gates = new Map<number, PromiseWithResolvers<void>>();
let releasedAll = false;
const gate = (request: number): Promise<void> => {
	if (releasedAll) return Promise.resolve();
	let gate = gates.get(request);
	if (!gate) {
		gate = Promise.withResolvers<void>();
		gates.set(request, gate);
	}
	return gate.promise;
};
const openGate = (request?: number): void => {
	if (request === undefined) {
		releasedAll = true;
		for (const gate of gates.values()) gate.resolve();
		return;
	}
	gates.get(request)?.resolve();
};

const model = createMockModel({
	provider,
	handler: async () => {
		// The transport entering means both the broker and the local slot were
		// granted for this request; calls are recorded before the handler runs.
		const request = model.calls.length;
		write(`${request}.start`);
		await gate(request);
		return { content: [{ type: "text", text: `reply ${role} ${request}` }] };
	},
});

// Enqueue observability for the parent: wrap the daemon-backed broker (installed
// by the Settings import) so each acquire marks `.enqueued` only once the daemon
// has processed its acquire line. A client-side wire-write would not prove that,
// so the marker waits for a barrier: a follow-up acquire on a private lane rides
// the same tunnel after this request's line, and the unit answers tunnels in
// order — its grant proves the earlier line was handled. The barrier takes a
// slot on its own lane only and is released immediately.
const installedBroker = __providerInFlightForTesting.getBroker();
if (installedBroker) {
	let enqueued = 0;
	configureProviderSlotBroker({
		acquire: (brokerProvider, limit, signal, options) => {
			const index = ++enqueued;
			const pending = installedBroker.acquire(brokerProvider, limit, signal, options);
			void Promise.resolve(installedBroker.acquire(`${brokerProvider}-barrier`, 1))
				.then(barrierRelease => {
					write(`${index}.enqueued`);
					barrierRelease();
				})
				.catch(() => {});
			return pending;
		},
	});
}

const controllers = new Map<number, AbortController>();
let settled = 0;
let failures = 0;
/** Request numbers that reached a terminal state (done, abort, or error). */
const terminal = new Set<number>();
const fire = (request: number): void => {
	if (request < 1 || request > count) return;
	const controller = controllers.get(request) ?? new AbortController();
	controllers.set(request, controller);
	const explicit = priorities[request - 1];
	write(`${request}.sent`);
	void (async () => {
		try {
			const stream = await streamFn(model, context, {
				maxInFlightRequests: { [provider]: limit },
				signal: controller.signal,
				...(Number.isFinite(explicit) ? { requestPriority: explicit } : {}),
			});
			await stream.result();
			write(`${request}.done`);
		} catch (error) {
			if (controller.signal.aborted) write(`${request}.abort`);
			else {
				failures++;
				fs.writeFileSync(marker(`${request}.error`), `${error}\n`);
			}
		} finally {
			terminal.add(request);
			settled++;
		}
	})();
};

const abortAll = (): void => {
	for (const controller of controllers.values()) controller.abort(new Error("integration abort"));
};

write("up");
void (async () => {
	for await (const line of console) {
		const [command, argument] = line.trim().split(/\s+/);
		const request = argument === undefined ? undefined : Number(argument);
		if (command === "go") {
			if (request === undefined) for (let i = 1; i <= count; i++) fire(i);
			else fire(request);
		} else if (command === "release") {
			openGate(request);
		} else if (command === "abort") {
			abortAll();
		}
	}
})();

// Requests settle asynchronously after their command returns, so the exit
// decision is a settle poll, not part of the stdin loop: the child leaves as
// soon as every request is done, aborted, or failed. A request that never
// settled by the deadline fails the fixture — the exit code carries it to the
// parent's expectChildrenExit0.
const deadline = Date.now() + 120_000;
while (settled < count && Date.now() < deadline) await Bun.sleep(25);
await closeDaemonClient();
const unsettled = Array.from({ length: count }, (_, index) => index + 1).filter(request => !terminal.has(request));
if (unsettled.length > 0) {
	console.error(`${role}: requests never settled: ${unsettled.join(", ")}`);
	process.exit(1);
}
process.exit(failures > 0 ? 1 : 0);
