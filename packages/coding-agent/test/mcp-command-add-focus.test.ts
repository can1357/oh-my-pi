import { describe, expect, test } from "bun:test";
import { MCPCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/mcp-command-controller";
import { useMcpTestEnv } from "./helpers/halve-mcp-command";
import { createInteractiveModeContext, createMcpManagerStub } from "./helpers/interactive-mode-context";

function createController() {
	const ctx = createInteractiveModeContext({ mcpManager: createMcpManagerStub({}) });
	const show = ctx.showEditorAreaDialog as unknown as {
		mock: { calls: unknown[][]; results: Array<{ value?: { close: () => void } }> };
	};
	return { controller: new MCPCommandController(ctx), show };
}

describe("/mcp add opens the wizard on its own root", () => {
	useMcpTestEnv();

	// The wizard root routes every key to the field the current step shows. Handing focus to the transport list
	// instead leaves the dialog unfocused as soon as a step renders without one, and `Command`/`URL` then ignore
	// all input: no typing, no Enter, no Esc. `/mcp add` without an inline name started on `Name`, which never
	// rendered a list first, so only the inline-name form froze.
	for (const command of ["/mcp add example-mcp-name", "/mcp add"]) {
		test(`"${command}" leaves focus handling to the wizard`, async () => {
			const { controller, show } = createController();

			await controller.handle(command);
			try {
				expect(show.mock.calls).toHaveLength(1);
				expect(show.mock.calls[0]![1]).toBeUndefined();
			} finally {
				show.mock.results[0]?.value?.close();
			}
		});
	}
});
