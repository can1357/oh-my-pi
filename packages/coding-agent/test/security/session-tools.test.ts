import { describe, expect, test } from "bun:test";
import { SECURITY_SESSION_TOOLS } from "../../src/security/coordinator";
import { getBundledAgent } from "../../src/task/agents";

describe("security scan session tools", () => {
	test("every tool the bundled security-reviewer declares is allowed in the scan session", () => {
		const reviewer = getBundledAgent("security-reviewer");
		expect(reviewer?.tools).toEqual(["read", "find", "grep", "glob", "lsp", "ast_grep"]);
		for (const tool of reviewer?.tools ?? []) {
			expect(SECURITY_SESSION_TOOLS).toContain(tool);
		}
	});
});
