import { prompt } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { cfgDisasmBackend } from "../disasm/active";
import readSourcesDoc from "../prompts/tools/read-sources.md" with { type: "text" };

/** Built-in read reference, also available to help:// without loading the reader itself. */
export function getReadDocTopics(settings: Settings, reference: readonly string[]): Record<string, string> {
	return {
		sources: prompt.render(readSourcesDoc, { BINARY_VIEWS: cfgDisasmBackend.get(settings) !== undefined }),
		urls: reference.map(line => `- ${line}`).join("\n"),
	};
}
