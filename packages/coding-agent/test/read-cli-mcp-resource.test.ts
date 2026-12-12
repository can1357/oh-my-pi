import { expect, it } from "bun:test";
import * as path from "node:path";
import { withReadProject, writeReadMcp } from "./helpers/Ucodingagen24";

it("omp read resolves native, opaque, wrapped, and skill MCP resources and reports missing resources", async () => {
	await withReadProject(async ({ projectDir, read }) => {
		const local = path.join(projectDir, ".omp", "skills", "local-skill");
		const remote = "skill://fixture/remote-skill/SKILL.md";
		const resources = ["test://alpha", "urn:fixture:gamma", "test://beta", remote];
		await Bun.write(path.join(local, "SKILL.md"), "---\nname: local-skill\ndescription: Local skill.\n---\n");
		await Bun.write(path.join(local, "ref.md"), "local skill ref\n");
		await Bun.write(path.join(projectDir, "notes.md"), "project notes\n");
		await writeReadMcp(projectDir);

		const { exitCode, output, error } = await read(
			resources[0],
			resources[1],
			`mcp://${resources[2]}`,
			`notes.md;skill://local-skill/ref.md;${remote}`,
			"test://missing",
		);
		expect(exitCode).toBe(1);
		for (const resource of resources) expect(output).toContain(`fixture content for ${resource}`);
		expect(output).toContain("project notes");
		expect(output).toContain("local skill ref");
		expect(error).not.toContain("Unknown skill");
		expect(error).toContain('No MCP server has resource "test://missing"');
	});
}, 30_000);
