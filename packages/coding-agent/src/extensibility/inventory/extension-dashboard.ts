import type { ExtensionInspectorSource } from "./inspector-model";
import type { MCPRuntimeSource } from "./mcp-runtime";
import { type Extension, type ExtensionProvider } from "./types";

/** Runtime operations remain owned by the embedding application. */
export interface ExtensionDashboardRuntime {
	/** Effective `disabledExtensions`, across every config layer. */
	getDisabledExtensions(): string[];
	/** Adds (`disabled`) or removes `id` in the global `disabledExtensions`, leaving its other entries as they are. */
	setExtensionDisabled(id: string, disabled: boolean): void;
	/**
	 * Why item toggles cannot change the effective `disabledExtensions` — a layer above the global
	 * config (project config, `--config`, session override) replaces the global list — or
	 * `undefined` when they can.
	 */
	disabledExtensionsLock(): string | undefined;
	getProviders(): readonly ExtensionProvider[];
	loadExtensions(disabledIds: string[]): Promise<Extension[]>;
	toggleProvider(providerId: string): boolean;
	persistMcpToggle(name: string, enabled: boolean, sourcePath?: string): Promise<void>;
	applyMcpToggle(name: string, enabled: boolean): Promise<void>;
	subscribeMcpChanges(onChange: () => void): Array<() => void>;
	mcpSource?: MCPRuntimeSource;
	inspectorSource?: ExtensionInspectorSource;
}
