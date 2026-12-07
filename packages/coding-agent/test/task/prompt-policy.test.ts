import { describe, expect, it } from "bun:test";
import { resolveDelegationBias } from "@oh-my-pi/pi-catalog/compat/delegation";
import { getBundledModel, getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { effectiveDelegationBias } from "@oh-my-pi/pi-coding-agent/task/prompt-policy";

const full = getBundledModel("openai", "gpt-4o");

describe("effectiveDelegationBias", () => {
	it("keeps the catalog bias when the smol role is unset", () => {
		expect(resolveDelegationBias(full)).toBe("balanced");
		expect(effectiveDelegationBias(full, Settings.isolated())).toBe("balanced");
		// An unset smol falls back to `default` or the built-in list, either of which may pick a cheaper model.
		const sameDefault = Settings.isolated({ modelRoles: { default: "openai/gpt-4o" } });
		expect(effectiveDelegationBias(full, sameDefault)).toBe("balanced");
		// A smol alias that expands to no concrete pattern names no model either.
		const danglingAlias = Settings.isolated({ modelRoles: { smol: "@default" } });
		expect(effectiveDelegationBias(full, danglingAlias)).toBe("balanced");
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

	it("restrains a session whose smol selector dispatch aliases to the active model", () => {
		const grok = getBundledModel("cursor", "cursor-grok-4.5");
		expect(resolveDelegationBias(grok)).toBe("balanced");
		const smol = (selector: string) =>
			effectiveDelegationBias(grok, Settings.isolated({ modelRoles: { smol: selector } }));
		// A retired effort-tier id resolves to its collapsed family, with or without a provider or thinking selector.
		expect(smol("cursor/cursor-grok-4.5-low")).toBe("restrained");
		expect(smol("cursor/cursor-grok-4.5-high:high")).toBe("restrained");
		expect(smol("cursor-grok-4.5-medium")).toBe("restrained");
		// A retired tier of a sibling family resolves to that family, and an exact sibling id stays distinct.
		expect(smol("cursor/cursor-grok-4.5-low-fast")).toBe("balanced");
		expect(smol("cursor/cursor-grok-4.6")).toBe("balanced");

		// A per-effort wire id routes to the logical model that owns it.
		const ernie = getBundledModel("aimlapi", "baidu/ernie-4-5-21b-a3b");
		expect(resolveDelegationBias(ernie)).toBe("balanced");
		const wireRoute = Settings.isolated({ modelRoles: { smol: "aimlapi/baidu/ernie-4-5-21b-a3b-thinking" } });
		expect(effectiveDelegationBias(ernie, wireRoute)).toBe("restrained");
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
		expect(effectiveDelegationBias(full, settings)).toBe("balanced");
		settings.setModelRole("smol", "gpt-4o");
		expect(effectiveDelegationBias(full, settings)).toBe("restrained");
	});
});
