/**
 * `mcp` daemon module: the MCP host shared by every omp session.
 *
 * One unit is one upstream MCP server ({@link McpEndpoint}), keyed by
 * `mcpUnitKey`: a modern server is a single unit for all sessions, a
 * handshake-era one a unit per MCP manager. Sessions ask
 * {@link MCP_RESOLVE_METHOD} for a server's era, `open` its unit and `attach`
 * a tunnel speaking newline-delimited MCP 2026-07-28. The store with era
 * records and cached results lives in the module's state directory.
 */
import { type } from "@oh-my-pi/omptype";
import { isRecord } from "@oh-my-pi/pi-utils";
import { normalizeMCPTransportError } from "../../mcp/errors";
import {
	encodeHostError,
	MCP_MODULE_KIND,
	MCP_MODULE_VERSION,
	MCP_RESOLVE_METHOD,
	type McpEra,
	type McpResolveReply,
	type McpServerSpec,
	type McpUnitParams,
	mcpUnitPolicy,
} from "../../mcp/host/contract";
import { McpEndpoint, McpEraResolver } from "../../mcp/host/endpoint";
import type { McpPeerState, McpUpstreams } from "../../mcp/host/peer";
import { mcpUpstreams } from "../../mcp/host/peers";
import { RemoteMcpHost } from "../../mcp/host/remote-host";
import { McpStore } from "../../mcp/host/store";
import type { DaemonModule, ModuleContext, ModuleOpen, ModuleUnit } from "../module";

const StdioSpec = type({
	transport: "'stdio'",
	command: "string",
	args: "string[]",
	cwd: "string",
	env: "Record<string, string>",
	spawnEnv: "Record<string, string>",
	timeoutMs: "number",
	"requestIdFormat?": "'string' | 'number'",
});
const RemoteSpec = type({
	transport: "'http' | 'sse'",
	url: "string",
	headers: "Record<string, string>",
	timeoutMs: "number",
	"headerPolicy?": "'origin-locked'",
	"requestIdFormat?": "'string' | 'number'",
});
const ChildState = type({ pid: "number", startedAt: "number", stdin: "number", stdout: "number", stderr: "number" });
const PeerState = type({ child: ChildState, state: "unknown" });

function parseSpec(value: unknown): McpServerSpec {
	const spec = isRecord(value) && value.transport === "stdio" ? StdioSpec(value) : RemoteSpec(value);
	if (spec instanceof type.errors) throw new Error(`invalid mcp server spec: ${spec.summary}`);
	return spec;
}

function parseUnitParams(value: unknown): McpUnitParams {
	if (!isRecord(value) || typeof value.name !== "string" || typeof value.idleMs !== "number") {
		throw new Error("invalid mcp unit params");
	}
	return { spec: parseSpec(value.spec), era: parseEra(value.era), name: value.name, idleMs: value.idleMs };
}

function parseEra(value: unknown): McpEra {
	if (value !== "modern" && value !== "legacy") throw new Error(`invalid mcp era: ${String(value)}`);
	return value;
}

let store: McpStore | undefined;
let resolver: McpEraResolver | undefined;
let remote: RemoteMcpHost | undefined;
let generationPeers: ((unitId: string, spec: McpServerSpec) => McpUpstreams) | undefined;

/** Installed only inside an application generation, never in the supervisor. */
export function setMcpGenerationPeers(peers: (unitId: string, spec: McpServerSpec) => McpUpstreams): void {
	generationPeers = peers;
}

export function openGenerationMcp(context: ModuleContext, request: ModuleOpen, restore?: McpPeerState): ModuleUnit {
	return endpoint(context, request.unitId, parseUnitParams(request.params), restore);
}

export function mcpSpec(params: unknown): McpServerSpec {
	return parseUnitParams(params).spec;
}

function endpoint(context: ModuleContext, unitId: string, params: McpUnitParams, peer?: McpPeerState): McpEndpoint {
	if (!store) throw new Error("mcp module is not initialized");
	const { spec, era, name, idleMs } = params;
	const unit = new McpEndpoint({
		unitId,
		spec,
		era,
		name,
		store,
		upstreams:
			generationPeers?.(unitId, spec) ??
			(spec.transport === "stdio" || !remote ? mcpUpstreams : remote.forUnit(unitId, spec)),
		deps: { spawn: spec => context.spawn(spec) },
		idleMs,
		changed: unitId => context.changed(unitId),
		restore: peer && { peer, adopt: child => context.adoptChild(child) },
	});
	if (spec.transport !== "stdio" && remote) {
		const host = remote;
		void unit.exited.then(() => host.release(unitId));
	}
	return unit;
}

/** The MCP host: one unit per upstream server, shared according to its era. */
export const mcpModule: DaemonModule = {
	kind: MCP_MODULE_KIND,
	version: MCP_MODULE_VERSION,
	handoff: process.platform === "win32" ? undefined : "exec",
	policy(params) {
		const unit = parseUnitParams(params);
		return mcpUnitPolicy(unit.spec, unit.era, unit.idleMs);
	},
	init(context) {
		store = McpStore.open(context.stateDir);
		resolver = new McpEraResolver(store, mcpUpstreams, spec => context.spawn(spec));
		if (!generationPeers && process.platform !== "win32") remote ??= new RemoteMcpHost(context);
	},
	open(context, request) {
		return endpoint(context, request.unitId, parseUnitParams(request.params));
	},
	async call(_context, method, params) {
		if (method !== MCP_RESOLVE_METHOD) throw new Error(`unknown mcp method: ${method}`);
		if (!resolver) throw new Error("mcp module is not initialized");
		const spec = parseSpec(params);
		let reply: McpResolveReply;
		try {
			reply = { era: await resolver.resolve(spec) };
		} catch (error) {
			// A rejected call reaches the client as a bare string; the session needs the structured failure.
			const failure = normalizeMCPTransportError(error, {
				transport: spec.transport === "stdio" ? "stdio" : "http",
				stage: "connect",
			});
			reply = { error: encodeHostError(failure) };
		}
		return reply;
	},
	async restore(context, request, state) {
		if (!store || !isRecord(state) || typeof state.name !== "string" || typeof state.idleMs !== "number") {
			return undefined;
		}
		let peer: McpPeerState | undefined;
		if (state.peer !== undefined) {
			const parsed = PeerState(state.peer);
			if (parsed instanceof type.errors) return undefined;
			peer = parsed;
		}
		let spec: McpServerSpec;
		if (state.remote !== undefined) {
			const child = ChildState(state.remote);
			if (child instanceof type.errors) return undefined;
			const restored = await remote?.adopt(request.unitId, child);
			if (!restored) return undefined;
			spec = restored;
		} else {
			const restored = StdioSpec(state.spec);
			if (restored instanceof type.errors) return undefined;
			spec = restored;
		}
		return endpoint(
			context,
			request.unitId,
			{ spec, era: parseEra(state.era), name: state.name, idleMs: state.idleMs },
			peer,
		);
	},
	async park(signal) {
		await remote?.park(signal);
	},
	cancelUpgrade() {
		remote?.rollback();
	},
	async dispose(reason) {
		// Probes write their verdict to the store; they must be gone before it closes.
		await resolver?.dispose();
		resolver = undefined;
		store?.close();
		store = undefined;
		if (reason !== "reexec") {
			remote?.close();
			remote = undefined;
		}
	},
};
