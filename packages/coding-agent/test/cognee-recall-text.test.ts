import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import {
	computeCogneeDatasetScope,
	loadCogneeConfig,
	sanitizeCogneeDatasetName,
} from "@oh-my-pi/pi-coding-agent/cognee/config";
import { extractRecallContext, fitRecallContext } from "@oh-my-pi/pi-coding-agent/cognee/recall-text";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { projectBankSegment } from "@oh-my-pi/pi-coding-agent/mnemopi/config";

afterEach(() => {
	vi.restoreAllMocks();
});

describe("extractRecallContext", () => {
	it("extracts the sectioned context block from a hybrid completion prompt", () => {
		const expected = [
			"## Relevant passages",
			"We use Postgres.",
			"---",
			"Migrations run with sqitch.",
			"",
			"## Related facts",
			"- service -- uses -- postgres",
		].join("\n");
		const prompt = [
			"The question is: `what db?`",
			"Answer using this sectioned context. Keep the answer brief and do not use information outside the context.",
			"",
			"Context:",
			`\`${expected}\``,
		].join("\n");

		expect(extractRecallContext(prompt, "what db?")).toBe(expected);
	});

	it("handles Active session guidance tail and fails open when the question does not match", () => {
		const withGuidance = "The question is: `q`\nContext:\n`ctx`\n\n## Active session guidance\n- x";
		expect(extractRecallContext(withGuidance, "q")).toBe("ctx");

		const mismatched = "  The question is: `other`\nContext:\n`ctx`  ";
		expect(extractRecallContext(mismatched, "q")).toBe(mismatched.trim());
	});
});

describe("fitRecallContext", () => {
	it("drops trailing passages before facts and truncates unsectioned text with an ellipsis", () => {
		const p1 = `P1 ${"a".repeat(97)}`;
		const p2 = `P2 ${"b".repeat(97)}`;
		const p3 = `P3 ${"c".repeat(97)}`;
		const facts = "## Related facts\n- service -- uses -- postgres";
		const full = `## Relevant passages\n${p1}\n---\n${p2}\n---\n${p3}\n\n${facts}`;

		const budget = full.length - 150;
		const fitted = fitRecallContext(full, budget);
		expect(fitted.length).toBeLessThanOrEqual(budget);
		expect(fitted).toContain(facts);
		expect(fitted).toContain(p1);
		expect(fitted).not.toContain(p3);

		const unsectioned = "x".repeat(500);
		const truncated = fitRecallContext(unsectioned, 100);
		expect(truncated.length).toBeLessThanOrEqual(100);
		expect(truncated.endsWith("…")).toBe(true);
	});

	it("keeps a clipped prefix of the last passage when no whole passage fits", () => {
		const passage = `Only passage ${"z".repeat(400)}`;
		const fitted = fitRecallContext(`## Relevant passages\n${passage}`, 120);

		// Not the empty string the caller would discard: a real excerpt of the server's match survives.
		expect(fitted.length).toBeGreaterThan(0);
		expect(fitted.length).toBeLessThanOrEqual(120);
		expect(fitted).toContain("## Relevant passages");
		expect(fitted).toContain("Only passage zzz");
		expect(fitted.endsWith("…")).toBe(true);
	});

	it("keeps a clipped passage within budget when a preamble and facts section surround it", () => {
		const preamble = "Preamble line";
		const passage = `Only passage ${"z".repeat(400)}`;
		const facts = "## Related facts\n- service -- uses -- postgres";
		const full = `${preamble}\n\n## Relevant passages\n${passage}\n\n${facts}`;

		const fitted = fitRecallContext(full, 120);
		expect(fitted.length).toBeLessThanOrEqual(120);
		expect(fitted).toContain(preamble);
		expect(fitted).toContain("Only passage zzz");
		// The facts section the fit exists to preserve must survive intact, not lose its last character.
		expect(fitted.endsWith(facts)).toBe(true);
	});
});

describe("dataset naming and scoping", () => {
	it("sanitizes dataset names and computes scopes for all scoping modes", () => {
		expect(sanitizeCogneeDatasetName("my project", "omp")).toBe("my_project");
		expect(sanitizeCogneeDatasetName("project-x_2.0", "omp")).toBe("project-x_2_0");
		expect(sanitizeCogneeDatasetName("...", "omp")).toBe("omp");
		expect(sanitizeCogneeDatasetName("___", "omp")).toBe("___");
		expect(sanitizeCogneeDatasetName("  ", "omp")).toBe("omp");

		const cwd = "/work/example-repo";
		const expectedProject = `omp_${projectBankSegment(path.resolve(cwd))}`;

		const globalConfig = loadCogneeConfig(Settings.isolated({ "cognee.scoping": "global" }));
		expect(computeCogneeDatasetScope(globalConfig, cwd)).toEqual({
			datasetName: "omp",
			globalDatasetName: "omp",
			recallDatasetNames: ["omp"],
		});

		const perProjectConfig = loadCogneeConfig(Settings.isolated({ "cognee.scoping": "per-project" }));
		expect(computeCogneeDatasetScope(perProjectConfig, cwd)).toEqual({
			datasetName: expectedProject,
			globalDatasetName: undefined,
			recallDatasetNames: [expectedProject],
		});

		const taggedConfig = loadCogneeConfig(Settings.isolated({ "cognee.scoping": "per-project-tagged" }));
		expect(computeCogneeDatasetScope(taggedConfig, cwd)).toEqual({
			datasetName: expectedProject,
			globalDatasetName: "omp",
			recallDatasetNames: [expectedProject, "omp"],
		});
	});
});
