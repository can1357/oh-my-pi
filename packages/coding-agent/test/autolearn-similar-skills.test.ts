import { describe, expect, it } from "bun:test";
import type { ManagedSkillEntry } from "@oh-my-pi/pi-coding-agent/autolearn/managed-skills";
import {
	groupSimilarSkills,
	MAX_SIMILAR_SKILLS,
	rankSimilarSkills,
} from "@oh-my-pi/pi-coding-agent/autolearn/similar-skills";

const entry = (name: string, description: string): ManagedSkillEntry => ({ name, description, path: `/x/${name}` });

const undo = entry("crm-prod-bulk-undo", "Hoàn tác mutation hàng loạt trên prod từ activity log");
const docx = entry("docx-node-generation", "Generate styled Word forms in Node with the docx library");

describe("rankSimilarSkills", () => {
	it("matches a reworded description across diacritics and ignores unrelated skills", () => {
		const similar = rankSimilarSkills(
			"crm-undo-mass-mutation",
			"Hoan tac thay doi hang loat tren prod bang activity log",
			[undo, docx],
			0.2,
		);
		expect(similar.map(skill => skill.name)).toEqual(["crm-prod-bulk-undo"]);
		expect(similar[0].description).toBe(undo.description);
	});

	it("skips the skill being written and returns nothing when the threshold is 0", () => {
		expect(rankSimilarSkills(undo.name, undo.description, [undo], 0.2)).toEqual([]);
		expect(rankSimilarSkills("crm-undo", undo.description, [undo], 0)).toEqual([]);
	});

	it("keeps words that are Object.prototype keys", () => {
		const ctor = entry("ts-constructor-overloads", "Typed constructor overload signatures");
		const similar = rankSimilarSkills("constructor-overloads-guide", "Constructor injection patterns", [ctor], 0.2);
		expect(similar.map(skill => skill.name)).toEqual([ctor.name]);
	});

	it("does not hold a create that shares only a common project prefix", () => {
		const crm = [
			entry("crm-deploy-staging", "Deploy the CRM to staging with Jenkins"),
			entry("crm-lead-import", "Diagnose a failed lead file import"),
			entry("crm-call-analysis", "Analyze monthly call logs per employee"),
			entry("crm-revenue-formula", "Change the revenue formula and verify on prod"),
			entry("crm-order-filter", "Add a filter to the orders list"),
		];
		expect(rankSimilarSkills("crm-export-csv", "Export the orders table as CSV", crm, 0.2)).toEqual([]);
		const similar = rankSimilarSkills("crm-import-leads", "Diagnose a failed lead import file", crm, 0.2);
		expect(similar.map(skill => skill.name)).toEqual(["crm-lead-import"]);
	});

	it("does not hold a create that shares only one name word with the single existing skill", () => {
		const deploy = entry("crm-deploy", "Deploy to staging");
		expect(rankSimilarSkills("crm-export", "Export orders as CSV", [deploy], 0.2)).toEqual([]);
	});

	it("returns the best matches first, capped", () => {
		const many = Array.from({ length: MAX_SIMILAR_SKILLS + 2 }, (_, i) =>
			entry(`deploy-staging-${i}`, `Deploy the app to staging, variant ${"x".repeat(i + 3)}`),
		);
		const exact = entry("deploy-app-staging", "Deploy the app to staging");
		const similar = rankSimilarSkills("deploy-app-staging-now", "Deploy the app to staging", [...many, exact], 0.2);
		expect(similar).toHaveLength(MAX_SIMILAR_SKILLS);
		expect(similar[0].name).toBe("deploy-app-staging");
		for (let i = 1; i < similar.length; i++) expect(similar[i - 1].score).toBeGreaterThanOrEqual(similar[i].score);
	});
});

describe("groupSimilarSkills", () => {
	it("groups near-duplicates transitively and leaves distinct skills out", () => {
		const reworded = entry("crm-undo-mass-mutation", "Hoàn tác thay đổi hàng loạt trên prod bằng activity log");
		const groups = groupSimilarSkills([docx, undo, reworded]);
		expect(groups.map(group => group.map(skill => skill.name))).toEqual([
			["crm-prod-bulk-undo", "crm-undo-mass-mutation"],
		]);
	});
});
