import { describe, expect, it, spyOn } from "bun:test";
import { classifyInstallTarget, handleMarketplaceInstall } from "@oh-my-pi/pi-coding-agent/cli/classify-install-target";

const KNOWN = new Set(["my-marketplace"]);

describe("classifyInstallTarget", () => {
	it("classifies plugin@marketplace as marketplace when marketplace is registered", () => {
		expect(classifyInstallTarget("hello@my-marketplace", KNOWN)).toEqual({
			type: "marketplace",
			name: "hello",
			marketplace: "my-marketplace",
		});
	});

	it.each([
		["bare-name", KNOWN],
		["pkg@1.2.3", KNOWN],
		["hello@my-marketplace", new Set<string>()],
		// Scoped packages are always npm, even when the suffix names a registered marketplace.
		["@scope/pkg@my-marketplace", KNOWN],
		["my.plugin", KNOWN],
	])("classifies %p as npm", (spec, known) => {
		expect(classifyInstallTarget(spec, known)).toEqual({ type: "npm", spec });
	});

	it.each([
		".",
		"..",
		"~",
		"./pkg",
		"../pkg",
		".\\pkg",
		"..\\pkg",
		"~/pkg",
		"~\\pkg",
		"/abs/path",
		"C:\\abs\\path",
		"C:/abs/path",
		"\\\\server\\share",
	])("classifies %p as local", spec => {
		expect(classifyInstallTarget(spec, KNOWN)).toEqual({ type: "local", path: spec });
	});
});

it("marketplace dry-run validates preconditions and emits a preview without invoking installPlugin", async () => {
	const manager = { validateInstallPlugin: async () => undefined, installPlugin: async () => undefined };
	const validationSpy = spyOn(manager, "validateInstallPlugin");
	const installSpy = spyOn(manager, "installPlugin");
	const previews: unknown[] = [];
	const handled = await handleMarketplaceInstall(
		manager,
		{ type: "marketplace", name: "hello", marketplace: "my-marketplace" },
		{ dryRun: true, force: true, scope: "project" },
		preview => previews.push(preview),
	);

	expect(handled).toBe(true);
	expect(validationSpy).toHaveBeenCalledWith("hello", "my-marketplace", { force: true, scope: "project" });
	expect(installSpy).not.toHaveBeenCalled();
	expect(previews).toEqual([{ dryRun: true, action: "install", plugin: "hello", marketplace: "my-marketplace" }]);
});
