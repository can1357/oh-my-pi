import type { ExtensionDashboardRuntime } from "../../../extensibility/inventory/extension-dashboard";
import { getMCPConfigPath } from "@oh-my-pi/pi-utils";
import { parseRuleAgents, parseRuleConditionAndScope } from "../../../capability/rule";
import type { EffectiveExtensionRoots } from "../../../capability/types";
import { PROVENANCE_LABELS, type Settings } from "../../../config/settings";
import { getAllProvidersInfo } from "../../../discovery";
import type { CustomTool } from "../../../extensibility/custom-tools/types";
import { setMcpServerEnabled } from "../../../mcp/config-writer";
import type { MCPManager } from "../../../mcp/manager";
import { MCP_CONNECTION_STATUS_EVENT_CHANNEL } from "../../../mcp/startup-events";
import type { EventBus } from "../../../utils/event-bus";
import { toolFileHeaderDescription } from "./inspector-runtime";
import { applyMcpToggleRuntime } from "./mcp-runtime";
import { loadAllExtensions, toggleProvider } from "./state-manager";

import { cfgDisabledExtensionList, cfgDisabledExtensions, cfgEnabledExtensions } from "../../../extensibility/settings";
import { cfgMcpAllowedServers, cfgMcpEnableProjectConfig } from "../../../mcp/settings";

/** Bind the dashboard's display-only contract to the live application. */
export function createExtensionDashboardRuntime(options: {
	cwd: string;
	settings: Settings;
	/** Session extension-package lanes, so plugin and configured-package modules are listed. */
	extensionRoots?: () => EffectiveExtensionRoots;
	mcpManager?: MCPManager;
	eventBus?: EventBus;
	onMcpToolsChanged?: (tools: CustomTool[]) => Promise<void> | void;
	browserMcpFilterEnabled?: () => boolean;
}): ExtensionDashboardRuntime {
	const { cwd, settings, extensionRoots, mcpManager, eventBus, onMcpToolsChanged, browserMcpFilterEnabled } = options;
	return {
		getDisabledExtensions: () => cfgDisabledExtensions.get(settings),
		setExtensionDisabled: (id, disabled) => cfgDisabledExtensionList.setMember(settings, id, { member: disabled }),
		getToggleBlocks() {
			const owner = cfgDisabledExtensionList.provenance(settings);
			const list = cfgDisabledExtensionList.get(settings);
			// A session override, or an empty project / `--config` list, replaces the global list outright.
			if (owner === "runtime" || ((owner === "project" || owner === "overlay") && list.length === 0))
				return { all: `Set by ${PROVENANCE_LABELS[owner]}`, ids: new Map() };
			const ids = new Map<string, string>();
			const enabled = cfgEnabledExtensions.get(settings);
			if (enabled.length > 0) {
				const reason = `Enabled by ${PROVENANCE_LABELS[cfgEnabledExtensions.provenance(settings)]}`;
				for (const id of enabled) ids.set(id, reason);
			}
			// Higher layers append after the global entries: copies beyond the global count are theirs.
			const remaining = new Map<string, number>();
			const global = settings.getGlobalSettings()[cfgDisabledExtensionList.id];
			if (Array.isArray(global)) for (const id of global) remaining.set(id, (remaining.get(id) ?? 0) + 1);
			const disabledBy = `Disabled by ${PROVENANCE_LABELS[owner]}`;
			for (const id of list) {
				const left = remaining.get(id) ?? 0;
				if (left > 0) remaining.set(id, left - 1);
				else if (!ids.has(id)) ids.set(id, disabledBy);
			}
			return { ids };
		},
		getProviders: getAllProvidersInfo,
		loadExtensions: disabledIds =>
			loadAllExtensions(cwd, disabledIds, extensionRoots?.(), mcpManager?.getBuiltinDrops()),
		toggleProvider,
		async persistMcpToggle(name, enabled, sourcePath) {
			await setMcpServerEnabled({
				userPath: getMCPConfigPath("user", cwd),
				projectPath: cfgMcpEnableProjectConfig.get(settings) ? getMCPConfigPath("project", cwd) : undefined,
				sourcePath,
				name,
				enabled,
			});
		},
		applyMcpToggle: (name, enabled) =>
			applyMcpToggleRuntime({
				name,
				enabled,
				cwd,
				manager: mcpManager,
				session: onMcpToolsChanged ? { refreshMCPTools: onMcpToolsChanged } : undefined,
				discovery: {
					enableProjectConfig: cfgMcpEnableProjectConfig.get(settings),
					filterExa: true,
					filterBrowser: browserMcpFilterEnabled?.() ?? false,
					allowedServers: cfgMcpAllowedServers.get(settings),
				},
				onStatus: event => eventBus?.emit(MCP_CONNECTION_STATUS_EVENT_CHANNEL, event),
			}),
		subscribeMcpChanges(onChange) {
			const subscriptions: Array<() => void> = [];
			if (eventBus) subscriptions.push(eventBus.on(MCP_CONNECTION_STATUS_EVENT_CHANNEL, onChange));
			if (mcpManager)
				subscriptions.push(
					mcpManager.addNotificationListener(onChange),
					mcpManager.addConnectionStatusListener(onChange),
					mcpManager.addCatalogChangeListener(onChange),
				);
			return subscriptions;
		},
		mcpSource: mcpManager,
		inspectorSource: {
			readToolHeader: toolFileHeaderDescription,
			parseRule: raw => ({ ...parseRuleConditionAndScope(raw), agents: parseRuleAgents(raw.agents) }),
		},
	};
}
