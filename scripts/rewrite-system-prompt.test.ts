import { expect, test } from "bun:test";
import { planRewrite, preservesTokens } from "./rewrite-system-prompt";

test.each([
	['{{#has tools "edit"}}', "{{/has}}"],
	['{% if "edit" in tools %}', "{% endif %}"],
	["{%- if a -%}{# note #}", "{%- endif -%}"],
])("sends only the prose between wrapping tags to the model: %s", (open, close) => {
	const core = "Please use the editor for each change.";
	expect(planRewrite(`${open}- ${core}${close}`).prose).toMatchObject([{ prefix: `${open}- `, core, suffix: close }]);
});

test("rejects a rewrite that drops an inline control tag", () => {
	const [entry] = planRewrite("For every change, {% if a %}use the editor{% endif %} when available.").prose;
	expect(preservesTokens("Use {% if a %}the editor{% endif %} for changes.", entry.tokens)).toBe(true);
	expect(preservesTokens("Use {% if a %}the editor for changes.", entry.tokens)).toBe(false);
});
