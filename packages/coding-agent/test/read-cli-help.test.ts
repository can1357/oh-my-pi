import { expect, it } from "bun:test";
import { withReadProject } from "./helpers/Ucodingagen24";

it("omp read serves its own help without a tool registry", async () => {
	await withReadProject(async ({ read }) => {
		const { exitCode, output, error } = await read("help://read", "help://read/sources", "help://read/urls");
		expect(error).toBe("");
		expect(exitCode).toBe(0);
		expect(output).toContain("help://read/sources");
		expect(output).toContain("help://read/urls");
		expect(output).toContain("SQLite");
		expect(output).toContain("proc://");
	});
}, 60_000);
