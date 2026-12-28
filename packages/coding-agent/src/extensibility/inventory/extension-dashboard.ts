import type { ExtensionInspectorSource } from "./inspector-model";
import type { MCPRuntimeSource } from "./mcp-runtime";
import { type Extension, type ExtensionProvider } from "./types";

/** Why the global disable list cannot change an item's state. */
export interface ExtensionToggleBlocks {
	/** Set when another layer replaces the global list outright: blocks every item. */
	readonly all?: string;
	/** Per id: a higher layer disables it, or `enabledExtensions` keeps it on. */
	readonly ids: ReadonlyMap<string, string>;
}

/** Runtime operations remain owned by the embedding application. */
export interface ExtensionDashboardRuntime {
	/** Effective disabled ids: every layer's `disabledExtensions` minus `enabledExtensions`. */
	getDisabledExtensions(): string[];
	/** Adds or removes `id` in the global disable list, leaving its other entries as they are. */
	setExtensionDisabled(id: string, disabled: boolean): void;
	/** Items whose state a global write cannot change, and why. */
	getToggleBlocks(): ExtensionToggleBlocks;
	getProviders(): readonly ExtensionProvider[];
	loadExtensions(disabledIds: string[]): Promise<Extension[]>;
	toggleProvider(providerId: string): boolean;
	persistMcpToggle(name: string, enabled: boolean, sourcePath?: string): Promise<void>;
	applyMcpToggle(name: string, enabled: boolean): Promise<void>;
	subscribeMcpChanges(onChange: () => void): Array<() => void>;
	mcpSource?: MCPRuntimeSource;
	inspectorSource?: ExtensionInspectorSource;
}
