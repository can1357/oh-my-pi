import { describe, expect, it } from "bun:test";
import { resolveDelegationBias } from "@oh-my-pi/pi-catalog/compat/delegation";
import { getBundledModel, getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { effectiveDelegationBias } from "@oh-my-pi/pi-coding-agent/task/prompt-policy";

const full = getBundledModel("openai", "gpt-4o");

describe("effectiveDelegationBias", () => {
	it("restrains a session whose smol role is unset", () => {
		expect(resolveDelegationBias(full)).toBe("balanced");
		expect(effectiveDelegationBias(full, Settings.isolated())).toBe("restrained");
		// An unset smol inherits the configured default, even when that differs from the active model.
		const inheritsDefault = Settings.isolated({ modelRoles: { default: "openai/gpt-4o-mini" } });
		expect(effectiveDelegationBias(full, inheritsDefault)).toBe("restrained");
	});

	it("restrains a session whose smol role names the active model", () => {
		expect(effectiveDelegationBias(full, Settings.isolated({ modelRoles: { smol: "openai/gpt-4o" } }))).toBe(
			"restrained",
		);
		// By its bare id, in any case.
		expect(effectiveDelegationBias(full, Settings.isolated({ modelRoles: { smol: "GPT-4o" } }))).toBe("restrained");
		// Through a role alias and with a thinking selector.
		const viaDefault = Settings.isolated({ modelRoles: { default: "openai/gpt-4o", smol: "@default:low" } });
		expect(effectiveDelegationBias(full, viaDefault)).toBe("restrained");
	});

	it("keeps the catalog bias when smol names a distinct model", () => {
		const settings = Settings.isolated({ modelRoles: { smol: "openai/gpt-4o-mini" } });
		expect(effectiveDelegationBias(full, settings)).toBe(resolveDelegationBias(full));
	});

	it("keeps the catalog bias when smol only fuzzy-matches the active model", () => {
		// `gpt-4o` is a substring of the active `gpt-4o-mini`, but dispatch takes the exact `gpt-4o` match.
		const mini = getBundledModel("openai", "gpt-4o-mini");
		expect(resolveDelegationBias(mini)).toBe("balanced");
		expect(effectiveDelegationBias(mini, Settings.isolated({ modelRoles: { smol: "gpt-4o" } }))).toBe("balanced");
	});

	it("keeps the catalog bias when a thinking suffix completes a literal model id", () => {
		// `nanogpt/coding-router:low` is a catalog model of its own, not the router at low effort.
		const router = getBundledModel("nanogpt", "nanogpt/coding-router");
		expect(resolveDelegationBias(router)).toBe("balanced");
		const sameRouter = Settings.isolated({ modelRoles: { smol: "nanogpt/nanogpt/coding-router" } });
		expect(effectiveDelegationBias(router, sameRouter)).toBe("restrained");
		const lowTier = Settings.isolated({ modelRoles: { smol: "nanogpt/nanogpt/coding-router:low" } });
		expect(effectiveDelegationBias(router, lowTier)).toBe("balanced");
	});

	it("never relaxes a catalog bias that is already more restrained", () => {
		const gated = getBundledModels("openai").find(model => resolveDelegationBias(model) === "gated");
		if (!gated) throw new Error("Expected a bundled gated OpenAI model");
		expect(effectiveDelegationBias(gated, Settings.isolated())).toBe("gated");
		const distinctSmol = Settings.isolated({ modelRoles: { smol: "openai/gpt-4o-mini" } });
		expect(effectiveDelegationBias(gated, distinctSmol)).toBe("gated");
	});

	it("follows a smol role edit on the same settings and model", () => {
		const settings = Settings.isolated({ modelRoles: { smol: "openai/gpt-4o" } });
		expect(effectiveDelegationBias(full, settings)).toBe("restrained");
		settings.setModelRole("smol", "openai/gpt-4o-mini");
		expect(effectiveDelegationBias(full, settings)).toBe("balanced");
		settings.setModelRole("smol", undefined);
		expect(effectiveDelegationBias(full, settings)).toBe("restrained");
	});
});
