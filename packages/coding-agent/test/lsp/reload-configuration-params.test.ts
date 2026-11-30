// Regression coverage for issue #8383: `lsp reload` must re-send the configured settings instead of an empty object.
import { expect, test } from "bun:test";
import { reloadConfigurationParams } from "@oh-my-pi/pi-coding-agent/lsp/servers";
import type { ServerConfig } from "@oh-my-pi/pi-coding-agent/lsp/types";

test("reloadConfigurationParams re-sends configured settings, else an empty object", () => {
	const base: ServerConfig = { command: "tsls", args: [], fileTypes: [".ts"], rootMarkers: [] };
	const settings = { typescript: { format: { semicolons: "insert" } } };
	expect(reloadConfigurationParams({ ...base, settings })).toEqual({ settings });
	expect(reloadConfigurationParams(base)).toEqual({ settings: {} });
});
