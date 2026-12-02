/** The extension inspector's state: the extension shown, its expansion (reset on another extension), live sources. */
import { signal } from "@oh-my-pi/pi-tui";
import type { MCPRuntimeSource } from "../../../extensibility/inventory/mcp-runtime";
import type { Extension } from "../../../extensibility/inventory/types";
import { type ExtensionInspectorSource, inspectorKey, type ToolRuntimeSource } from "./extensions-data";

export class ExtensionInspectorModel {
	readonly rev = signal(0);
	extension: Extension | null = null;
	expanded = false;
	/** Rows the inspector may fill (0: no budget). */
	height = 0;
	mcpSource: MCPRuntimeSource | undefined;
	toolSource: ToolRuntimeSource | undefined;
	#key: string | null = null;

	constructor(readonly source?: ExtensionInspectorSource) {}

	#touch(): void {
		this.rev.update(rev => rev + 1);
	}

	setExtension(extension: Extension | null): void {
		const key = inspectorKey(extension);
		if (key !== this.#key) {
			this.expanded = false;
			this.#key = key;
		}
		this.extension = extension;
		this.#touch();
	}

	setMcpSource(source: MCPRuntimeSource | undefined): void {
		this.mcpSource = source;
		this.#touch();
	}

	setToolSource(source: ToolRuntimeSource | undefined): void {
		this.toolSource = source;
		this.#touch();
	}

	setHeight(height: number): void {
		this.height = Number.isFinite(height) ? Math.max(0, Math.trunc(height)) : 0;
		this.#touch();
	}

	toggleExpanded(): boolean {
		this.expanded = !this.expanded;
		this.#touch();
		return this.expanded;
	}
}
