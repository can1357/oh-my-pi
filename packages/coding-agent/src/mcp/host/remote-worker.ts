/**
 * The daemon's HTTP and SSE sessions live here, below McpEndpoint. Only the
 * daemon's inherited pipes can reach this worker. In particular neither the
 * launch command nor the daemon's snapshots carry remote credentials.
 */
import { runFramedStdioWorker } from "../../daemon/modules/speech-frames";
import { normalizeMCPTransportError } from "../errors";
import type { MCPSubscriptionFilter } from "../protocol";
import type { JsonRpcError } from "../types";
import { encodeHostError, MCP_REMOTE_PROTOCOL, type McpEra, type McpRemoteSpec } from "./contract";
import type { McpPeer, McpPeerSubscription, McpRoot } from "./peer";
import { mcpUpstreams } from "./peers";

export type RemoteCommand =
	| { type: "start"; peer: string; spec: McpRemoteSpec; era: McpEra }
	| { type: "close"; peer: string; reason: string }
	| { type: "request"; peer: string; method: string; params: Record<string, unknown>; progress: boolean }
	| { type: "listen"; peer: string; filter: MCPSubscriptionFilter; meta: Record<string, unknown> }
	| { type: "park"; specs: [string, McpRemoteSpec][] }
	| { type: "resume"; protocol: number };

export type RemoteInput =
	| (RemoteCommand & { id: string })
	| { type: "cancel"; id: string }
	| { type: "roots"; id: string; roots: McpRoot[] }
	| { type: "rollback" };

export type RemoteEvent =
	| { type: "resumed"; id: string; protocol: number; specs: [string, McpRemoteSpec][]; peers: string[] }
	| { type: "result"; id: string; result: unknown }
	| { type: "error"; id: string; error: JsonRpcError }
	| { type: "progress"; id: string; progress: Record<string, unknown> }
	| { type: "notification"; id: string; method: string; params: Record<string, unknown> }
	| { type: "ended"; id: string }
	| { type: "closed"; peer: string }
	| { type: "roots"; id: string; peer: string };

/** Re-entered through the CLI's private worker selector. */
export async function runMcpRemoteWorker(): Promise<void> {
	await runFramedStdioWorker<RemoteInput, RemoteEvent>(channel => {
		const peers = new Map<string, McpPeer>();
		const requests = new Map<string, AbortController>();
		const subscriptions = new Map<string, McpPeerSubscription>();
		const roots = new Map<string, (roots: McpRoot[]) => void>();
		let parked: { specs: [string, McpRemoteSpec][]; events: RemoteEvent[] } | undefined;

		function send(event: RemoteEvent): void {
			if (parked) parked.events.push(event);
			else channel.send(event);
		}

		function readRoots(peer: string): Promise<McpRoot[]> {
			const id = crypto.randomUUID();
			const answer = Promise.withResolvers<McpRoot[]>();
			roots.set(id, answer.resolve);
			send({ type: "roots", id, peer });
			return answer.promise;
		}

		async function execute(command: RemoteCommand & { id: string }, signal: AbortSignal): Promise<unknown> {
			const { id } = command;
			if (command.type === "start") {
				const { peer, spec, era } = command;
				const upstream = await mcpUpstreams.start(
					spec,
					era,
					{
						spawn() {
							throw new Error("The remote worker cannot start subprocesses");
						},
						roots: () => readRoots(peer),
					},
					signal,
				);
				if (signal.aborted) {
					await upstream.close("start abandoned");
					signal.throwIfAborted();
				}
				peers.set(peer, upstream);
				void upstream.closed.then(() => {
					peers.delete(peer);
					send({ type: "closed", peer });
				});
				return;
			}
			if (command.type === "resume") {
				if (command.protocol !== MCP_REMOTE_PROTOCOL) throw new Error("Incompatible MCP worker protocol");
				// The old image drained calls. Its subscriptions and roots belong to
				// links which no longer exist; the new image opens its own.
				for (const [request, controller] of requests) if (request !== id) controller.abort();
				for (const subscription of subscriptions.values()) subscription.close();
				for (const resolve of roots.values()) resolve([]);
				roots.clear();
				if (!parked) throw new Error("MCP worker was not prepared for handoff");
				channel.send({
					type: "resumed",
					id,
					protocol: MCP_REMOTE_PROTOCOL,
					specs: parked.specs,
					peers: [...peers.keys()],
				});
				parked = undefined;
				return;
			}
			if (command.type === "park") {
				// The acknowledgement is the last frame of this image, so exec
				// cannot split a credential-bearing frame across two decoders.
				parked = { specs: command.specs, events: [] };
				return;
			}
			const peer = peers.get(command.peer);
			if (command.type === "close") return peer?.close(command.reason);
			if (!peer) throw new Error("MCP remote upstream closed");
			if (command.type === "request") {
				return peer.request(command.method, command.params, {
					signal,
					onProgress: command.progress ? progress => send({ type: "progress", id, progress }) : undefined,
				});
			}
			const subscription = await peer.listen(
				command.filter,
				command.meta,
				(method, params) => send({ type: "notification", id, method, params }),
				signal,
			);
			if (signal.aborted) {
				subscription.close();
				signal.throwIfAborted();
			}
			subscriptions.set(id, subscription);
			void subscription.ended.then(() => {
				subscriptions.delete(id);
				send({ type: "ended", id });
			});
			return subscription.acknowledged;
		}

		channel.onMessage(command => {
			if (command.type === "rollback") {
				const events = parked?.events;
				parked = undefined;
				if (events) for (const event of events) channel.send(event);
				return;
			}
			const { id } = command;
			if (command.type === "roots") {
				roots.get(id)?.(command.roots);
				roots.delete(id);
				return;
			}
			if (command.type === "cancel") {
				requests.get(id)?.abort();
				subscriptions.get(id)?.close();
				return;
			}
			const controller = new AbortController();
			requests.set(id, controller);
			void execute(command, controller.signal).then(
				result => {
					requests.delete(id);
					if (command.type === "resume") return;
					const event: RemoteEvent = { type: "result", id, result };
					if (command.type === "park") channel.send(event);
					else send(event);
				},
				error => {
					requests.delete(id);
					const failure = normalizeMCPTransportError(error, { transport: "http", stage: "receive" });
					const event: RemoteEvent = { type: "error", id, error: encodeHostError(failure) };
					if (command.type === "resume") channel.send(event);
					else send(event);
				},
			);
		});
	});
}
