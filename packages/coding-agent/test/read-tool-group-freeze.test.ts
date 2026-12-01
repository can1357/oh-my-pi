import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { isSettled, jsx } from "@oh-my-pi/pi-tui";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";
import { createInteractiveModeContext, renderTranscript } from "./helpers/interactive-mode-context";

function successResult() {
	return { content: [{ type: "text", text: "x" }], isError: false };
}

describe("read group transcript settling", () => {
	beforeAll(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
	});

	afterAll(() => resetSettingsForTest());

	it("repaints a late read result after a sibling block lands below it", () => {
		const ctx = createInteractiveModeContext();
		const reads = ctx.presentReadGroup();
		reads.updateArgs({ path: "/tmp/example.ts:280-345" }, "id1");
		ctx.present(() => jsx("text", { spans: [{ t: "below" }] }), { live: true });

		reads.updateResult(successResult(), false, "id1");

		const out = renderTranscript(ctx).join("\n");
		expect(out).toContain("Read /tmp/example.ts:280-345");
		expect(out).toContain(PLAIN_THEME.symbols.symbol("status.success"));
		expect(out).not.toContain(PLAIN_THEME.symbols.symbol("status.pending"));
	});

	it.each([false, true])("only settles when sealed, even after a read completes: %s", completed => {
		const ctx = createInteractiveModeContext();
		const reads = ctx.presentReadGroup();
		reads.updateArgs({ path: "/tmp/a.ts" }, "id1");
		if (completed) reads.updateResult(successResult(), false, "id1");
		expect(isSettled(reads.block.node)).toBe(false);
		reads.seal();
		expect(isSettled(reads.block.node)).toBe(true);
	});
});
