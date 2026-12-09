import type { ExtensionInspectorSource } from "./inspector-model";
import type { MCPRuntimeSource } from "./mcp-runtime";
import { type Extension, type ExtensionProvider } from "./types";

/** Runtime operations remain owned by the embedding application. */
export interface ExtensionDashboardRuntime {
	/** Effective disabled ids, every settings layer merged. */
	getDisabledExtensions(): string[];
	/**
	 * Adds or removes `id` in the global disable list. Returns `false`, leaving the global list as it
	 * was, when a higher settings layer keeps `id`'s effective state from following.
	 */
	setExtensionDisabled(id: string, disabled: boolean): boolean;
	/** Disabled ids a global write cannot re-enable, and the settings layer that owns the effective list. */
	getLockedDisabledExtensions(): { ids: ReadonlySet<string>; owner: string };
	getProviders(): readonly ExtensionProvider[];
	loadExtensions(disabledIds: string[]): Promise<Extension[]>;
	toggleProvider(providerId: string): boolean;
	persistMcpToggle(name: string, enabled: boolean, sourcePath?: string): Promise<void>;
	applyMcpToggle(name: string, enabled: boolean): Promise<void>;
	subscribeMcpChanges(onChange: () => void): Array<() => void>;
	mcpSource?: MCPRuntimeSource;
	inspectorSource?: ExtensionInspectorSource;
}
