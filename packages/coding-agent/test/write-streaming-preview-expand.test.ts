import { describe, expect, it } from "bun:test";
import {
	decodeStreamedToolArgs,
	streamingStringKeysForTool,
} from "@oh-my-pi/pi-coding-agent/modes/controllers/tool-args-reveal";

describe("streamed write args decode", () => {
	it("shows content grown past the last throttled parse when rebuilt mid-stream", () => {
		// Provider-parsed args lag the raw buffer during a transcript rebuild.
		const staleContent = "line before throttle";
		const seenByProvider = `{"path":"/tmp/foo.ts","content":"${staleContent}`;
		const partialJson = `${seenByProvider}\\nGROWN_TAIL_SENTINEL`;
		const staleProviderArgs = { path: "/tmp/foo.ts", content: staleContent };

		const renderArgs = decodeStreamedToolArgs(partialJson, {
			rawInput: false,
			fullArgs: staleProviderArgs,
			streamingStringKeys: streamingStringKeysForTool("write", false),
		});

		expect(renderArgs).toMatchObject({
			path: staleProviderArgs.path,
			content: `${staleContent}\nGROWN_TAIL_SENTINEL`,
			__partialJson: partialJson,
		});
	});
});
