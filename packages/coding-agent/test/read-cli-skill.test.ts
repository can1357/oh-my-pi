import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { withReadProject, writeReadMcp } from "./helpers/Ucodingagen24";

async function writeSkill(dir: string, name: string): Promise<void> {
	await Bun.write(path.join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: CLI fixture.\n---\n# ${name}\n`);
}

describe("omp read skill resources", () => {
	it("starts MCP only for skill URLs that a local skill does not own", async () => {
		await Promise.all([
			withReadProject(async ({ projectDir, read }) => {
				await writeSkill(path.join(projectDir, ".omp", "skills"), "standalone-skill");
				const marker = path.join(projectDir, "mcp-started");
				await writeReadMcp(projectDir, ["-e", `await Bun.write(${JSON.stringify(marker)}, "started");`]);

				const local = await read("skill://standalone-skill;skill://standalone-skill/SKILL.md");
				expect(local.exitCode).toBe(0);
				expect(local.output).toContain("# standalone-skill");
				expect(local.error).toBe("");
				expect(await Bun.file(marker).exists()).toBe(false);
			}),
			withReadProject(async ({ projectDir, read }) => {
				await writeSkill(path.join(projectDir, ".omp", "skills"), "standalone-skill");
				const marker = path.join(projectDir, "mcp-started");
				await writeReadMcp(projectDir, ["-e", `await Bun.write(${JSON.stringify(marker)}, "started");`]);

				const unknown = await read("skill://nope");
				expect(unknown.exitCode).toBe(1);
				expect(unknown.error).toContain("Unknown skill: nope");
				expect(await Bun.file(marker).exists()).toBe(true);
			}),
		]);
	}, 60_000);

	it("reads extension skills configured outside .omp", async () => {
		await withReadProject(async ({ projectDir, read }) => {
			await writeSkill(path.join(projectDir, "ext-pkg", "skills"), "ext-skill");
			await Bun.write(path.join(projectDir, ".omp", "settings.json"), JSON.stringify({ extensions: ["./ext-pkg"] }));
			const { exitCode, output, error } = await read("skill://ext-skill");
			expect(exitCode).toBe(0);
			expect(output).toContain("# ext-skill");
			expect(error).toBe("");
		});
	}, 60_000);
});
