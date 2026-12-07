import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { validateAgentToolArguments } from "@oh-my-pi/pi-agent-core";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import type { Tool } from "@oh-my-pi/pi-coding-agent/tools";
import { WebSearchTool } from "@oh-my-pi/pi-coding-agent/web/search";
import { TempDir } from "@oh-my-pi/pi-utils";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import { resultText, toolSession } from "./helpers/Ucodingagen27";

/**
 * What the agent loop runs for a call that failed validation without its `i`: it offers `i` back to the tool's
 * adapter and validates the call with it, or keeps the failure when the adapter leaves `i` as the intent.
 */
function withIntentArgument(tool: Tool, args: Record<string, unknown>): Record<string, unknown> | undefined {
	const adapted = tool.adaptArguments?.(args);
	if (!adapted || Object.hasOwn(adapted.arguments, INTENT_FIELD)) return undefined;
	return validateAgentToolArguments(tool, { type: "toolCall", id: "call-1", name: tool.name, arguments: args });
}

let tmp: TempDir;
beforeEach(() => {
	tmp = TempDir.createSync("@omp-intent-args-");
	fs.mkdirSync(path.join(tmp.path(), "src"));
	fs.writeFileSync(path.join(tmp.path(), "src", "cfg.go"), "alpha\nbeta\ngamma\n");
});
afterEach(() => tmp.removeSync());

describe("read with its path written into `i`", () => {
	it("reads the file `i` names, selector included", async () => {
		const read = new ReadTool(toolSession(tmp.path()));
		const args = withIntentArgument(read, { [INTENT_FIELD]: "src/cfg.go:2-3" });
		expect(args).toEqual({ path: "src/cfg.go:2-3" });
		expect(resultText(await read.execute("call-1", args as never))).toContain("2:beta");
	});

	it.each([
		["an intent sentence naming the file", "Read src/cfg.go lines 2-3"],
		["a verb and the file", "read src/cfg.go"],
		["a token naming no file", "src/missing.go"],
		["the name of the missing field", "path"],
		["a folder", "src"],
	])("leaves %s as the intent", (_label, intent) => {
		const read = new ReadTool(toolSession(tmp.path()));
		expect(withIntentArgument(read, { [INTENT_FIELD]: intent })).toBeUndefined();
	});
});

describe("grep with its pattern written into `i`", () => {
	it("searches for the token `i` holds", async () => {
		const grep = new GrepTool(toolSession(tmp.path()));
		const args = withIntentArgument(grep, { [INTENT_FIELD]: "alpha|gamma", path: "src/cfg.go" });
		expect(args).toEqual({ pattern: "alpha|gamma", path: "src/cfg.go" });
		const text = resultText(await grep.execute("call-1", args as never));
		expect(text).toContain("alpha");
		expect(text).toContain("gamma");
		expect(text).not.toContain("beta");
	});

	it.each([
		["an intent sentence", "Find alpha in cfg.go"],
		["the name of a field", "path"],
	])("leaves %s as the intent", (_label, intent) => {
		const grep = new GrepTool(toolSession(tmp.path()));
		expect(withIntentArgument(grep, { [INTENT_FIELD]: intent, path: "src" })).toBeUndefined();
	});
});

describe("web_search with its query written into `i`", () => {
	it("searches for `i` when it is the call's only text", () => {
		const search = new WebSearchTool(toolSession(tmp.path()));
		const query = "Drizzle ORM window functions rowNumber over partitionBy orderBy API";
		expect(withIntentArgument(search, { [INTENT_FIELD]: query, max_tokens: 5000 })).toEqual({
			query,
			max_tokens: 5000,
		});
	});

	it.each([
		["an intent in the prompt's shape", { [INTENT_FIELD]: "Searching valibot docs for recursive schemas" }],
		[
			"an intent beside text in an undeclared field",
			{ [INTENT_FIELD]: "Search for valibot recursive feature", pattern: "valibot recursive schema" },
		],
	])("leaves %s as the intent", (_label, args) => {
		const search = new WebSearchTool(toolSession(tmp.path()));
		expect(withIntentArgument(search, args)).toBeUndefined();
	});
});
