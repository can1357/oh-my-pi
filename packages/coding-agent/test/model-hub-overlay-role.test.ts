import { describe, expect, it } from "bun:test";
import { liftHubRoleOverOverlay } from "../src/config/model-presets";
import { Settings } from "../src/config/settings";
import { useSettingsSandbox, writeYaml } from "./helpers/tcodingagen35-settings";

const OVERLAY_ROLES = {
	slow: "magpie/codex/overlay:high",
	smol: "magpie/cursor/overlay",
	plan: "magpie/codex/overlay:xhigh",
	advisor: "magpie/cursor/overlay@300k",
	task: "magpie/grok/overlay",
	tiny: "mlx/overlay",
	reviewer: "magpie/custom/overlay",
};

describe("model hub role assignment over a config overlay", () => {
	const box = useSettingsSandbox();

	async function load(): Promise<Settings> {
		const overlayPath = box.path("overlay.yml");
		await writeYaml(box.configPath, { modelRoles: { slow: "magpie/codex/global:high", default: "magpie/global" } });
		await writeYaml(overlayPath, { modelRoles: { ...OVERLAY_ROLES, default: "magpie/overlay" } });
		return Settings.loadIsolated({ agentDir: box.agentDir, cwd: box.cwd, configFiles: [overlayPath] });
	}

	it("keeps a global write under the overlay until the hub lifts the pick", async () => {
		const settings = await load();
		for (const role of Object.keys(OVERLAY_ROLES)) {
			const picked = `magpie/picked/${role}`;
			settings.setModelRole(role, picked);
			expect(settings.getModelRole(role)).toBe(OVERLAY_ROLES[role as keyof typeof OVERLAY_ROLES]);
			expect(settings.getModelRoleProvenance(role)).toBe("overlay");
			liftHubRoleOverOverlay(settings, role, picked);
			expect(settings.getModelRole(role)).toBe(picked);
			expect(settings.getModelRoleProvenance(role)).toBe("runtime");
		}
	});

	it("leaves default on the overlay and leaves an unshadowed role on its global write", async () => {
		const settings = await load();
		settings.setModelRole("default", "magpie/picked/default");
		liftHubRoleOverOverlay(settings, "default", "magpie/picked/default");
		expect(settings.getModelRole("default")).toBe("magpie/overlay");

		settings.setModelRole("custom", "magpie/picked/custom");
		liftHubRoleOverOverlay(settings, "custom", "magpie/picked/custom");
		expect(settings.getModelRole("custom")).toBe("magpie/picked/custom");
		expect(settings.getModelRoleProvenance("custom")).toBe("global");
	});

	it("clearing the lifted role reveals the overlay again", async () => {
		const settings = await load();
		settings.setModelRole("slow", "magpie/picked/slow");
		liftHubRoleOverOverlay(settings, "slow", "magpie/picked/slow");
		settings.setModelRole("slow", undefined);
		expect(settings.getModelRole("slow")).toBe(OVERLAY_ROLES.slow);
		expect(settings.getModelRoleProvenance("slow")).toBe("overlay");
	});
});
