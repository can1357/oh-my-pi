import type { ExtensionDashboardRuntime } from "../../../extensibility/inventory/extension-dashboard";
import { getMCPConfigPath } from "@oh-my-pi/pi-utils";
import { parseRuleAgents, parseRuleConditionAndScope } from "../../../capability/rule";
import type { EffectiveExtensionRoots } from "../../../capability/types";
import type { Settings } from "../../../config/settings";
import { getAllProvidersInfo } from "../../../discovery";
import type { CustomTool } from "../../../extensibility/custom-tools/types";
import { setMcpServerEnabled } from "../../../mcp/config-writer";
import type { MCPManager } from "../../../mcp/manager";
import { MCP_CONNECTION_STATUS_EVENT_CHANNEL } from "../../../mcp/startup-events";
import type { EventBus } from "../../../utils/event-bus";
import { toolFileHeaderDescription } from "./inspector-runtime";
import { applyMcpToggleRuntime } from "./mcp-runtime";
import { loadAllExtensions, toggleProvider } from "./state-manager";

import { cfgDisabledExtensions } from "../../../extensibility/settings";
import { PROVENANCE_LABELS } from "../../../internal-urls/cfg-protocol";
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
	/** The global config's own list; `undefined` when it does not set one. */
	const globalDisabled = (): readonly string[] | undefined => {
		const value = settings.getGlobalSettings()[cfgDisabledExtensions.id];
		return Array.isArray(value) ? value : undefined;
	};
	return {
		getDisabledExtensions: () => cfgDisabledExtensions.get(settings),
		setExtensionDisabled(id, disabled) {
			const before = globalDisabled();
			cfgDisabledExtensions.setMember(settings, id, { member: disabled });
			if (cfgDisabledExtensions.get(settings).includes(id) === disabled) return true;
			// A higher layer owns the effective list: a write it hides must not linger in config.yml.
			if (before === undefined) cfgDisabledExtensions.unset(settings);
			else cfgDisabledExtensions.set(settings, [...before]);
			return false;
		},
		getLockedDisabledExtensions() {
			const provenance = cfgDisabledExtensions.provenance(settings);
			const owner = PROVENANCE_LABELS[provenance];
			// A session override replaces the list wholesale: no global write reaches any of its ids.
			if (provenance === "runtime") return { ids: new Set(cfgDisabledExtensions.get(settings)), owner };
			// Appended layers repeat an id the global list also holds, so match global entries one for one.
			const remaining = new Map<string, number>();
			for (const id of globalDisabled() ?? []) remaining.set(id, (remaining.get(id) ?? 0) + 1);
			const ids = new Set<string>();
			for (const id of cfgDisabledExtensions.get(settings)) {
				const left = remaining.get(id) ?? 0;
				if (left > 0) remaining.set(id, left - 1);
				else ids.add(id);
			}
			return { ids, owner };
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
