import { describe, expect, it } from "bun:test";
import type { ToolViewState } from "../../../src/ui/tools/contract";
import { readPresenter } from "../../../src/ui/tools/read";

const pending: ToolViewState = { expanded: false, isPartial: true, argsComplete: false, executionStarted: false };
const page = "https://example.com/doc";

function expectPendingLink(path: string, target: string): void {
	const view = readPresenter.call?.({ path }, pending);
	expect(view?.head?.href).toBe(target);
	expect(view?.term?.link).toBe(target);
}

describe("pending read URL links", () => {
	it.each([":2,:9-10:raw", ":raw:2,:18-19"])("removes the entire repeated-colon list %s", suffix => {
		expectPendingLink(page + suffix, page);
	});

	it("repairs a collapsed scheme and strips a raw tail", () => {
		expectPendingLink("https:/example.com/doc:-20:raw", page);
	});

	it.each(["https://", `${page}:2,:`, `${page}:0`, `${page}:2:raw:9-10`])(
		"keeps incomplete or invalid input intact: %s",
		path => expectPendingLink(path, path),
	);
});
