import { expect, it } from "bun:test";
import { buildModel } from "../src/build";
import { getBundledModel } from "../src/models";
import { fixtureModel } from "./helpers/ucatalog1";

it("keeps Jev Router in chat while Jev Decisions resolves to judge", () => {
	const router = "typesafe/jev-router";
	for (const [id, kind] of [
		[router, "chat"],
		["typesafe/jev-1.13", "judge"],
	] as const) {
		expect(buildModel(fixtureModel(id, "openrouter", "openrouter", { reasoning: false })).kind).toBe(kind);
	}
	expect(getBundledModel("openrouter", router)).toMatchObject({ api: "openrouter", kind: "chat" });
});
