import { expect, it } from "bun:test";
import { dropSettingsGroupShadows } from "@oh-my-pi/pi-coding-agent/config/settings";

it("drops scalar group shadows without removing valid siblings or unrelated keys", () => {
	const kept = {
		tui: { resizeScrollback: "preserve" },
		autoResume: true,
		cycleOrder: ["a", "b"],
		permissions: { allow: ["Bash"] },
		$schema: "https://example.com/settings.schema.json",
	};
	const file = "/proj/.omp/settings.json";
	expect(dropSettingsGroupShadows({ ...kept, model: "opus", auth: { broker: "nonsense" } }, file)).toEqual({
		...kept,
		auth: {},
	});
	expect(dropSettingsGroupShadows({ tui: "fullscreen" }, file)).toEqual({});
});
