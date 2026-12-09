import type { ExtensionInspectorSource } from "./inspector-model";
import type { MCPRuntimeSource } from "./mcp-runtime";
import { type Extension, type ExtensionProvider } from "./types";

/** Runtime operations remain owned by the embedding application. */
export interface ExtensionDashboardRuntime {
	/** Effective disabled ids, every settings layer merged. */
	getDisabledExtensions(): string[];
	/** Adds or removes `id` in the global disable list, leaving its other entries as they are. */
	setExtensionDisabled(id: string, disabled: boolean): void;
	/**
	 * Display name of the layer above the global config whose list replaces the global one (e.g.
	 * "project config"), so global writes do not take effect; `undefined` when the global list applies.
	 */
	getDisabledExtensionsOwner(): string | undefined;
	getProviders(): readonly ExtensionProvider[];
	loadExtensions(disabledIds: string[]): Promise<Extension[]>;
	toggleProvider(providerId: string): boolean;
	persistMcpToggle(name: string, enabled: boolean, sourcePath?: string): Promise<void>;
	applyMcpToggle(name: string, enabled: boolean): Promise<void>;
	subscribeMcpChanges(onChange: () => void): Array<() => void>;
	mcpSource?: MCPRuntimeSource;
	inspectorSource?: ExtensionInspectorSource;
}
