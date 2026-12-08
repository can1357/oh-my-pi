import { expect, it } from "bun:test";
import { withReadProject, writeReadMcp } from "./helpers/Ucodingagen24";

it("omp read waits for pending MCP connections beyond the startup deadline", async () => {
	await withReadProject(async ({ projectDir, read }) => {
		// Handshake must outlast the real MCP startup deadline (250 ms).
		await writeReadMcp(projectDir, undefined, { FIXTURE_HANDSHAKE_DELAY_MS: "700" });
		const { exitCode, output, error } = await read("test://alpha");
		expect(exitCode).toBe(0);
		expect(error).toBe("");
		expect(output).toContain("fixture content for test://alpha");
	});
}, 30_000);
