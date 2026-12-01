import { describe, expect, it } from "bun:test";
import type { BankScope } from "@oh-my-pi/pi-coding-agent/hindsight/bank";
import type { HindsightApi, MentalModelSummary } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import {
	diffMentalModelContent,
	ensureMentalModels,
	loadMentalModelsBlock,
	renderMentalModelsBlock,
	resolveSeedsForScope,
} from "@oh-my-pi/pi-coding-agent/hindsight/mental-models";

const bank = "omp";
function mental(id: string, content: string, extra: Partial<MentalModelSummary> = {}): MentalModelSummary {
	return { id, name: id, bank_id: bank, content, ...extra };
}

function fakeApi(items: MentalModelSummary[] | Error) {
	const created: unknown[] = [];
	const api = {
		async listMentalModels() {
			if (items instanceof Error) throw items;
			return { items };
		},
		async createMentalModel(
			_bankId: string,
			_name: string,
			_query: string,
			options: { id?: string; tags?: string[] },
		) {
			created.push(options);
			return { operation_id: `op-${created.length}` };
		},
	} as unknown as HindsightApi;
	return { api, created };
}

describe("resolveSeedsForScope", () => {
	it.each(["global", "per-project", "per-project-tagged"] as const)("uses only retain-time tags for %s", mode => {
		const tag = "project:omp";
		const scope: BankScope =
			mode === "per-project-tagged"
				? { bankId: bank, retainTags: [tag], recallTags: [tag], recallTagsMatch: "any" }
				: { bankId: mode === "per-project" ? "omp-myproj" : bank };
		const seeds = resolveSeedsForScope(scope, mode);
		expect(seeds.find(seed => seed.id === "user-preferences")?.tags).toEqual([]);
		const project = seeds.find(seed => seed.id.startsWith("project-conventions"));
		if (mode === "global") expect(project).toBeUndefined();
		else if (mode === "per-project") expect(project).toMatchObject({ id: "project-conventions", tags: [] });
		else
			expect(project).toMatchObject({
				id: "project-conventions-omp",
				legacyIds: ["project-conventions"],
				tags: [tag],
			});
	});
});

describe("resolveSeedsForScope maxTokens", () => {
	const scope: BankScope = { bankId: "omp-myproj" };

	it("keeps each seed's built-in budget when no override is set", () => {
		for (const seed of resolveSeedsForScope(scope, "per-project")) {
			expect(seed.maxTokens).toBeGreaterThanOrEqual(2048);
		}
	});

	it("applies hindsight.mentalModelMaxTokens to every seed", () => {
		const seeds = resolveSeedsForScope(scope, "per-project", 6000);
		expect(seeds.length).toBeGreaterThan(0);
		expect(seeds.every(seed => seed.maxTokens === 6000)).toBe(true);
	});
});

describe("ensureMentalModels", () => {
	it("creates missing seeds without replacing operator-edited models", async () => {
		const existing = mental("user-preferences", "", { name: "Edited", source_query: "old query", tags: ["legacy"] });
		const { api, created } = fakeApi([existing]);
		const seed = {
			id: "project-conventions",
			name: "Project conventions",
			sourceQuery: "query",
			tags: ["project:omp"],
		};
		await ensureMentalModels(api, bank, [{ ...seed, id: existing.id, tags: [] }, seed], false);
		expect(created).toEqual([expect.objectContaining({ id: seed.id, tags: seed.tags })]);
	});

	it.each(["a", "b"])("reuses legacy seeds only when their tags match project %s", async project => {
		const legacy = "project-conventions";
		const { api, created } = fakeApi([mental(legacy, "", { tags: ["project:a"] })]);
		const seed = {
			id: `${legacy}-${project}`,
			name: "Project conventions",
			sourceQuery: "query",
			tags: [`project:${project}`],
			legacyIds: [legacy],
		};
		await ensureMentalModels(api, bank, [seed], false);
		expect(created).toEqual(project === "a" ? [] : [expect.objectContaining({ id: seed.id })]);
	});

	it("does not create seeds when listing existing models fails", async () => {
		const { api, created } = fakeApi(new Error("network down"));
		await ensureMentalModels(api, bank, [{ id: "x", name: "X", sourceQuery: "q", tags: [] }], false);
		expect(created).toEqual([]);
	});
});

describe("renderMentalModelsBlock", () => {
	const truncation = "[mental-model snapshot truncated at render budget]";
	it("retains complete bodies and wrappers when they fit", () => {
		const long = "L".repeat(9_000);
		const block = renderMentalModelsBlock([mental("User Preferences", "short"), mental("Project", long)], 16_000);
		expect(block).toStartWith("<mental_models>\n");
		expect(block).toEndWith("\n</mental_models>");
		expect(block).toContain("# User Preferences\n");
		expect(block).toContain("short");
		expect(block).toContain(long);
		expect(block).not.toContain(truncation);
	});

	it("gives unused shares of short models to longer ones", () => {
		const short = ["a".repeat(1_000), "c".repeat(1_000)];
		const block = renderMentalModelsBlock(
			[mental("A", short[0]), mental("B", "b".repeat(20_000)), mental("C", short[1])],
			10_000,
		);
		expect(block.length).toBeLessThanOrEqual(10_000);
		expect(block.length).toBeGreaterThan(9_800);
		for (const content of [...short, truncation]) expect(block).toContain(content);
	});

	it.each([["User Preferences"], ["Project Conventions", "Project Decisions", "User Preferences"]])(
		"respects the budget and keeps headings even when every model is oversized (#17548, %j)",
		(...names) => {
			const budget = 2_000;
			const block = renderMentalModelsBlock(
				names.map(name => mental(String(name), "x".repeat(20_000))),
				budget,
			);
			expect(block.length).toBeLessThanOrEqual(budget);
			expect(block).toContain(truncation);
			expect(block).toEndWith("\n</mental_models>");
			for (const name of names) expect(block).toContain(`# ${name}`);
		},
	);

	it("omits the block when there are no models or not enough room for the wrapper", () => {
		expect(renderMentalModelsBlock([], 16_000)).toBe("");
		expect(renderMentalModelsBlock([mental("User Preferences", "fact")], 60)).toBe("");
	});
});

describe("loadMentalModelsBlock", () => {
	it("returns undefined for blank snapshots and after list errors", async () => {
		for (const input of [[mental("A", ""), mental("B", "  ")], new Error("network down")]) {
			expect(await loadMentalModelsBlock(fakeApi(input).api, bank)).toBeUndefined();
		}
	});

	it("filters other projects without excluding untagged models", async () => {
		const { api } = fakeApi([
			mental("User Preferences", "global preference"),
			mental("Project A", "a convention", { tags: ["project:a"] }),
			mental("Project B", "b convention", { tags: ["project:b"] }),
		]);
		const block = await loadMentalModelsBlock(api, bank, undefined, ["project:b"]);
		expect(block).toContain("global preference");
		expect(block).toContain("b convention");
		expect(block).not.toContain("a convention");
	});
});

describe("diffMentalModelContent", () => {
	it("marks unchanged, removed and new lines, including a fresh model", () => {
		expect(diffMentalModelContent("alpha\nbeta\ngamma", "alpha\nzeta\ngamma").split("\n")).toEqual([
			"  alpha",
			"- beta",
			"+ zeta",
			"  gamma",
		]);
		expect(diffMentalModelContent(null, "fresh\ncontent")).toBe("+ fresh\n+ content");
	});

	it("caps both LCS input and rendered diff size", () => {
		const huge = Array.from({ length: 5_000 }, (_, i) => `line${i}`).join("\n");
		expect(diffMentalModelContent(null, huge, 5_000)).toContain("input capped at 1000 lines per side before diff");
		const limited = diffMentalModelContent(null, huge.split("\n", 500).join("\n"), 50).split("\n");
		expect(limited).toHaveLength(51);
		expect(limited.at(-1)).toMatch(/\[…\d+ln elided…\]$/);
	});
});
