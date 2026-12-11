import { afterEach, expect, it } from "bun:test";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { resetActiveRulesForTests, setActiveRules } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { RuleProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/rule-protocol";

function makeRule(name: string, content: string): Rule {
	return {
		name,
		path: `/tmp/${name}.md`,
		content,
		_source: { provider: "test", providerName: "test", path: `/tmp/${name}.md`, level: "user" },
	};
}

afterEach(resetActiveRulesForTests);

it("resolves and completes scoped subagent rules without leaking them to other callers (#10624)", async () => {
	setActiveRules([makeRule("main-only", "main body")]);
	const context = { rules: [makeRule("scout-only", "scout body")] };
	const handler = new RuleProtocolHandler();
	const scoped = parseInternalUrl("rule://scout-only");
	expect((await handler.resolve(scoped, context)).content.trim()).toBe("scout body");
	expect((await handler.complete(undefined, context)).map(c => c.value)).toEqual(["scout-only"]);
	await expect(handler.resolve(scoped)).rejects.toThrow("Unknown rule");
	expect((await handler.resolve(parseInternalUrl("rule://main-only"))).content.trim()).toBe("main body");
});
