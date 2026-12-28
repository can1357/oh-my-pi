import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { Settings } from "../../src/config/settings";
import type { CustomTool } from "../../src/extensibility/custom-tools/types";
import { SessionManager } from "../../src/session/session-manager";
import { SessionTools, type SessionToolsHost } from "../../src/session/session-tools";
import type { ToolCommandState } from "../../src/tools/tool-commands";

interface HeapSnapshot {
	snapshot: { meta: { node_fields: string[]; node_types: Array<string | string[]> } };
	nodes: number[];
	strings: string[];
}

function tool(name: string): AgentTool {
	return {
		name,
		label: name,
		description: "Command fixture",
		parameters: type({ q: "string" }),
		async execute() {
			return { content: [{ type: "text", text: "done" }] };
		},
	};
}

const builtIns = [tool("read"), tool("bash")];
const agent = new Agent({ initialState: { tools: builtIns } });
const toolCommands: ToolCommandState = {
	tools: new Map(builtIns.map(command => [command.name, command])),
	mountedNames: new Set(),
	builtInNames: new Set(["read", "bash"]),
	isActive: () => true,
};
const host: SessionToolsHost = {
	agent,
	sessionManager: SessionManager.inMemory(),
	settings: Settings.isolated(),
	effectiveExtensionRoots: () => ({}) as never,
	modelRegistry: {} as never,
	extensionRunner: () => undefined,
	clientBridge: () => undefined,
	agentKind: () => "main",
	isDisposed: () => false,
	isStreaming: () => false,
	steeringArrivalSignal: () => new AbortController().signal,
	steeringArrivalPromote: () => false,
	queuedMessageCount: () => 0,
	planModeEnabled: () => false,
	model: () => undefined,
	memoryBackendSession: () => ({}) as never,
	forcedSeq: () => 0,
	headFoldAllowed: () => true,
	onHeadFolded: () => {},
	persistedHead: () => undefined,
	clearMemoryPromotionSnapshot: () => {},
	captureMemoryPromotionSnapshot: () => {},
	emitNotice: () => {},
	mcpStartupMount: () => false,
	notifyCommandMetadataChanged: () => {},
	localProtocolOptions: () => ({}),
	evalPreludes: () => [],
	sessionAgents: () => [],
	waitForUser: dialog => dialog(),
};
const surface = new SessionTools(host, {
	baseSystemPrompt: [],
	toolRegistry: toolCommands.tools,
	toolCommands,
	builtInToolNames: ["read", "bash"],
	rebuildSystemPrompt: async () => ({ systemPrompt: ["commands"] }),
});
const options = { baseCatalogDelivered: false, baseRoutesDelivered: false };
let delivered = 0;
function consume(): void {
	const preview = surface.peekPendingToolCommandMountNotice(options);
	if (!preview) throw new Error("Expected a pending command notice");
	const consumed = surface.takePromptToolNotices({
		mount: { ...options, expectedContentKey: preview.contentKey },
		includeRoster: false,
	});
	if (consumed.mountNotice) delivered++;
	if (consumed.take) surface.releasePromptNoticeTake(consumed.take);
}

async function churn(): Promise<void> {
	for (let index = 0; index < 16; index++) {
		const name = ["mcp__retirement__command", String(index), "historical"].join("_");
		const command: CustomTool = {
			name,
			label: name,
			description: "Command fixture",
			parameters: type({ q: "string" }),
			mcpServerName: "retirement",
			mcpToolName: `command_${index}`,
			async execute() {
				return { content: [{ type: "text", text: "done" }] };
			},
		};
		await surface.refreshMCPTools([command]);
		consume();
		await surface.refreshMCPTools([]);
		consume();
	}
}
await churn();
// A fresh task lets GC discard native stack roots; fake time cannot end the current task.
for (let pass = 0; pass < 2; pass++) {
	await Bun.sleep(0);
	Bun.gc(true);
}
const heap = JSON.parse(Bun.generateHeapSnapshot("v8")) as HeapSnapshot;
const fields = heap.snapshot.meta.node_fields;
const typeOffset = fields.indexOf("type");
const nameOffset = fields.indexOf("name");
const types = heap.snapshot.meta.node_types[typeOffset];
if (typeOffset < 0 || nameOffset < 0 || !Array.isArray(types)) throw new Error("Unexpected heap snapshot schema");
let retained = 0;
for (let offset = 0; offset < heap.nodes.length; offset += fields.length) {
	if (types[heap.nodes[offset + typeOffset]!] !== "string") continue;
	const value = heap.strings[heap.nodes[offset + nameOffset]!];
	if (value?.startsWith("mcp__retirement__command_") && value.endsWith("_historical")) retained++;
}
process.stdout.write(JSON.stringify({ retained, mounted: toolCommands.mountedNames.size, delivered }));
