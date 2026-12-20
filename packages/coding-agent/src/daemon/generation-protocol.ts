/** Private, inherited process IPC. No client can select its own generation or send these frames. */
import type { PeerDown, PeerUp } from "../mcp/host/generation-peers";
import type { McpPeerState } from "../mcp/host/peer";
import type { ModuleClient, ModuleOpen } from "./module";
import type { UnitSnapshot } from "./protocol";

export const GENERATION_PROTOCOL = 1;

/** Keep cross-client coordinators and singleton stores with the owner of the public socket. */
const APPLICATION_MODULES = { mcp: true, infer: true, speech: true, predict: true, blob: true };
export function isGenerationModule(kind: string): boolean {
	return Object.hasOwn(APPLICATION_MODULES, kind);
}

export type GenerationInput =
	| { type: "open"; id: string; kind: string; request: ModuleOpen; restore?: McpPeerState }
	| {
			type: "call";
			id: string;
			kind: string;
			method: string;
			params: unknown;
			client: ModuleClient;
			target?: UnitSnapshot;
	  }
	| { type: "attach"; id: string; unitId: string; client: ModuleClient; channel?: string }
	| { type: "data"; tunnel: string; data: Uint8Array }
	| { type: "end"; tunnel: string }
	| { type: "drained"; tunnel: string }
	| { type: "released"; unitId: string; client: ModuleClient }
	| { type: "stop"; id: string; unitId: string; reason: string }
	| { type: "flush" | "drain" | "detach" | "resume"; id: string; unitId: string }
	| { type: "peer"; message: PeerDown }
	| { type: "shutdown" };

export interface GenerationState {
	label: string;
	pids: number[];
	busy: boolean;
}

export type GenerationOutput =
	| { type: "ready"; protocol: number; build: string; caps: Record<string, number> }
	| { type: "reply"; id: string; ok: true; value?: unknown }
	| { type: "reply"; id: string; ok: false; error: string }
	| { type: "state"; unitId: string; state: GenerationState }
	| { type: "exit"; unitId: string; exit: { exitCode?: number; reason?: string } }
	| { type: "data"; tunnel: string; data: string | Uint8Array; drain?: boolean }
	| { type: "end"; tunnel: string }
	| { type: "peer"; message: PeerUp };
