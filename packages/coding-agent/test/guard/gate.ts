import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	type ExtensionFactory,
	ExtensionRunner,
	ExtensionToolWrapper,
	type ExtensionUIContext,
	loadExtensionFromFactory,
	type ToolApprovalResolvedEvent,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { createGuardExtension } from "@oh-my-pi/pi-coding-agent/guard/index";
import type { GuardDelegation } from "@oh-my-pi/pi-coding-agent/guard/context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { stubTool } from "../helpers/agent-session-setup";
import { noopContextActions, noopExtensionActions } from "../helpers/sdk-bare-session";
import type { ScriptedModel } from "./harness";

interface Options {
	settings?: Settings | Record<string, unknown>;
	ui?: Partial<ExtensionUIContext>;
	extension?: ExtensionFactory;
	delegation?: () => GuardDelegation | undefined;
	cwd?: string;
	redact?: (text: string) => string;
	session?: SessionManager;
}

export async function gate(model: ScriptedModel, options: Options = {}) {
	const { settings: config, ui, extension, delegation, cwd = "/work", redact = text => text } = options;
	const settings =
		config instanceof Settings
			? config
			: Settings.isolated({ "guard.enabled": true, "tools.approvalMode": "yolo", ...config });
	const { session = SessionManager.inMemory(cwd) } = options;
	const runtime = new ExtensionRuntime();
	const ran: unknown[] = [];
	const probe: AgentTool = {
		...stubTool("probe", async (_id, args) => {
			ran.push(args);
			return { content: [{ type: "text", text: "ran" }] };
		}),
		approval: "exec",
	};
	const tools = new Map<string, AgentTool>([
		[probe.name, probe],
		["write", { ...stubTool("write"), effect: "write" }],
	]);
	const resolved: ToolApprovalResolvedEvent[] = [];
	const guard = createGuardExtension({
		model,
		settings,
		delegation,
		redact,
		getTool: name => tools.get(name),
		entries: () => session.getBranchView(),
		continuesSession: id => session.continuesSession(id),
		instructionFiles: () => [],
		operatorInstructions: () => undefined,
	});
	const events = new EventBus();
	const observer: ExtensionFactory = pi => {
		pi.on("tool_approval_resolved", event => void resolved.push(event));
		return extension?.(pi);
	};
	const extensions = await Promise.all(
		[guard, observer].map((factory, i) => loadExtensionFromFactory(factory, cwd, events, runtime, `<test-${i}>`)),
	);
	const registry = {} as ModelRegistry;
	const agent = delegation ? { kind: "sub" as const, id: "child", depth: 1, name: "child" } : undefined;
	const runner = new ExtensionRunner(
		extensions,
		runtime,
		cwd,
		session,
		registry,
		undefined,
		settings,
		undefined,
		undefined,
		agent,
	);
	const dialogs: string[] = [];
	const notifications: string[] = [];
	const statuses = new Map<string, string | undefined>();
	const overrides: Partial<ExtensionUIContext> = {
		approve: async prompt => {
			dialogs.push(prompt.full);
			return "once";
		},
		confirm: async (title, message) => {
			dialogs.push(`${title} ${message}`);
			return true;
		},
		notify: text => void notifications.push(text),
		setStatus: (key, text) => void statuses.set(key, text),
		...ui,
	};
	const screen = ui && Object.assign(Object.create(runner.getUIContext()), overrides);
	runner.initialize(noopExtensionActions(), noopContextActions(), undefined, screen);
	await runner.emit({ type: "session_start" });
	const context: AgentToolContext = {
		settings,
		sessionManager: session,
		modelRegistry: registry,
		model: undefined,
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort: () => {},
		hasUI: runner.hasUI(),
		ui: screen,
		approvalBroker: runner.approvalBroker,
		emitFinalToolCall: runner.emitFinalToolCall.bind(runner),
	};
	let calls = 0;
	return {
		runner,
		session,
		settings,
		context,
		ran,
		dialogs,
		resolved,
		notifications,
		statuses,
		run(args: object, tool = probe, id = `call-${++calls}`, signal?: AbortSignal) {
			tools.set(tool.name, tool);
			return new ExtensionToolWrapper(tool, runner).execute(id, args, signal, undefined, { ...context });
		},
	};
}
