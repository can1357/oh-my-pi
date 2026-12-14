import { expect, test } from "bun:test";
import { readPresenter } from "../../../src/ui/tools/read";
import { toolScreenSuite } from "./screens";

toolScreenSuite({ dir: "tools/read", name: "read", presenter: readPresenter });

const STATE = { expanded: false, isPartial: false, argsComplete: true, executionStarted: true };

test("a `;` list led by a URL renders as a file read, not a URL read without URL details", () => {
	const view = readPresenter.result?.(
		{
			content: [{ type: "text", text: "listing" }],
			details: { displayReadTargets: ["https://example.com", "src/a.ts"] },
		},
		STATE,
		{ path: "https://example.com;src/a.ts" },
	);
	expect(view?.term?.look).toBe("read");
});

test("a URL read without details still renders as a URL read", () => {
	const view = readPresenter.result?.(
		{ content: [{ type: "text", text: "Error: fetch failed" }], isError: true },
		STATE,
		{ path: "https://example.com" },
	);
	expect(view?.term?.look).toBe("read-url");
});
