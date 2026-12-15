import { describe, expect, it } from "bun:test";
import { type AstEditArgs, astEditPresenter } from "../../../src/ui/tools/ast-edit";
import type { ToolViewState } from "../../../src/ui/tools/contract";
import { toolScreenSuite } from "./screens";

/** The corpus records the old renderer's `inline` ("no background box"), which never framed the transcript block. */

toolScreenSuite({ dir: "tools/ast_edit", name: "ast_edit", presenter: { ...astEditPresenter, inline: true } });

describe("ast_edit args the model string-encoded", () => {
	const state: ToolViewState = { expanded: false, isPartial: false, argsComplete: true, executionStarted: false };
	// A call as persisted in a session (#21343): replaying it on --resume must render, not crash the process.
	const args = JSON.parse(
		'{"ops":"[{\\"pat\\":\\"Run($$$A)\\",\\"out\\":\\"Run(t.Context(), $$$A)\\"}]","paths":"[\\"src/cli/run_test.go\\"]"}',
	) as AstEditArgs;

	it("renders the call with no rewrite count or scope taken from the strings", () => {
		const view = astEditPresenter.call!(args, state);
		expect(view?.head).toEqual({ title: "AST Edit" });
		expect(view?.term).toEqual({ look: "ast_edit", phase: "call", subject: "?" });
	});

	it("renders an error result without a scope from the strings", () => {
		const view = astEditPresenter.result!(
			{ content: [{ type: "text", text: "Tool was not executed" }], isError: true },
			state,
			args,
		);
		expect(view?.head).toEqual({ title: "AST Edit" });
		expect(view?.term).toEqual({ look: "ast_edit", phase: "error", error: "Tool was not executed" });
	});
});
