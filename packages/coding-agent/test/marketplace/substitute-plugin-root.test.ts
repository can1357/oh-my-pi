import { expect, it } from "bun:test";
import { substitutePluginRoot } from "@oh-my-pi/pi-coding-agent/discovery/substitute-plugin-root";

// Concatenation avoids the noTemplateCurlyInString lint rule on the literal placeholders.
const CLAUDE_VAR = "$" + "{CLAUDE_PLUGIN_ROOT}";
const OMP_VAR = "$" + "{OMP_PLUGIN_ROOT}";

it("substitutePluginRoot replaces both variables recursively through strings, arrays and objects", () => {
	const input = {
		command: `${CLAUDE_VAR}:${OMP_VAR}`,
		args: ["--config", `${CLAUDE_VAR}/config.json`],
		env: { HOME: OMP_VAR },
	};
	expect(substitutePluginRoot(input, "/p")).toEqual({
		command: "/p:/p",
		args: ["--config", "/p/config.json"],
		env: { HOME: "/p" },
	});
});
