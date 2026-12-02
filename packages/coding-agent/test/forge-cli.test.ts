import { expect, it } from "bun:test";
import { type ForgeCliSpec, runForgeCli } from "@oh-my-pi/pi-coding-agent/utils/forge-cli";

const spec: ForgeCliSpec = {
	bin: process.execPath,
	displayName: "fixture forge",
	installMessage: "fixture runtime unavailable",
	env: { ...process.env },
	timeoutMs: 10_000,
};
const captureBytes = 8 * 1024 * 1024;

function write(expression: string, check = true) {
	return runForgeCli(spec, process.cwd(), ["-e", `process.stdout.write(${expression})`], undefined, check);
}

it("reports truncated stdout even when the forge exits successfully", async () => {
	const result = await write(`"x".repeat(${captureBytes}) + "OMITTED_AFTER_CAP"`, false);
	expect(result).toMatchObject({ exitCode: 0, stdoutTruncated: true });
	expect(result.stdout).not.toContain("OMITTED_AFTER_CAP");
	expect(result.stdout).toContain("subprocess output truncated after 8 MiB");
	expect(Buffer.byteLength(result.stdout)).toBeLessThan(captureBytes + 1024);
});

it("keeps stdout at the exact cap and does not interpret literal marker text as truncation", async () => {
	const exact = await write(`"x".repeat(${captureBytes})`);
	expect(exact.stdoutTruncated).not.toBe(true);
	expect(Buffer.byteLength(exact.stdout)).toBe(captureBytes);
	const marker = `[${spec.bin} subprocess output truncated after 8 MiB]`;
	const literal = await write(JSON.stringify(marker));
	expect(literal.stdoutTruncated).not.toBe(true);
	expect(literal.stdout).toBe(marker);
});
