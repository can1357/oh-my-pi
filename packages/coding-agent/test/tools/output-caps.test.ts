import { expect, it, mock } from "bun:test";
import { DEFAULT_MAX_BYTES, enforceInlineByteCap } from "@oh-my-pi/pi-coding-agent/tools/streaming-output";

const marker = /\[…\d+B elided…\]/;
const budget = 4096;
const makeLines = (count: number, suffix = "x".repeat(40)) =>
	Array.from({ length: count }, (_, index) => `line-${index + 1} ${suffix}`);

it("leaves output at the cap intact without spilling", async () => {
	const text = "a".repeat(budget);
	const saveArtifact = mock(() => "17");
	expect(await enforceInlineByteCap(text, { maxBytes: budget, saveArtifact })).toBe(text);
	expect(saveArtifact).not.toHaveBeenCalled();
});

it("uses the default budget if no maxBytes setting was supplied", async () => {
	const text = makeLines(2000).join("\n");
	const output = await enforceInlineByteCap(text, {});
	expect(output).toMatch(marker);
	expect(Buffer.byteLength(output)).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
	const atCap = "a".repeat(DEFAULT_MAX_BYTES);
	expect(await enforceInlineByteCap(atCap, {})).toBe(atCap);
});

it.each(["x".repeat(40), "é€😀".repeat(12)])(
	"keeps complete head and tail lines within the byte budget (%s)",
	async pad => {
		const source = makeLines(500, pad);
		const output = await enforceInlineByteCap(source.join("\n"), { maxBytes: budget });
		const lines = output.split("\n");
		const cut = lines.findIndex(line => marker.test(line));
		expect(cut).toBeGreaterThan(0);
		expect(cut).toBeLessThan(lines.length - 1);
		const head = lines.slice(0, cut);
		const tail = lines.slice(cut + 1);
		// Comparing whole lines to the original also detects corruption of multibyte characters.
		expect(head).toEqual(source.slice(0, head.length));
		expect(tail).toEqual(source.slice(-tail.length));
		expect(Buffer.byteLength(output)).toBeLessThanOrEqual(budget + 256);
		const headBytes = Buffer.byteLength(head.join("\n"));
		const tailBytes = Buffer.byteLength(tail.join("\n"));
		expect(headBytes).toBeLessThanOrEqual(Math.floor(budget * 0.6));
		expect(tailBytes).toBeLessThanOrEqual(Math.floor(budget * 0.25));
		expect(headBytes).toBeGreaterThan(tailBytes);
	},
);

it.each(["17", undefined])("points to full output only when the save succeeds (artifact: %s)", async id => {
	const text = makeLines(500).join("\n");
	const saveArtifact = mock(async (_full: string) => id);
	const output = await enforceInlineByteCap(text, { maxBytes: budget, saveArtifact });
	expect(saveArtifact).toHaveBeenCalledWith(text);
	expect(output).toMatch(marker);
	if (id) expect(output.endsWith("[raw output: local://17.log:raw]")).toBe(true);
	else expect(output).not.toContain("[raw output: local://");
});
