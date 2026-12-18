import { expect, it } from "bun:test";
import { spawn } from "@oh-my-pi/pi-utils/ptree";

// Regression for #3712: `Response(stream).bytes()` returns a raw `ArrayBuffer` once the body arrives in more than one
// chunk (subprocess stdout past ~128 KB), and callers relying on `Uint8Array` methods (`.indexOf`, `.subarray`)
// crashed. 256 KB is comfortably past that boundary without pinning the exact threshold.
it("ChildProcess.bytes() returns a Uint8Array regardless of stdout size", async () => {
	const size = 256 * 1024;
	const child = spawn([process.execPath, "-e", `process.stdout.write("a".repeat(${size}))`]);
	const bytes = await child.bytes();
	await child.exitedCleanly;
	expect(bytes).toBeInstanceOf(Uint8Array);
	expect(bytes.length).toBe(size);
	expect(bytes.indexOf(0)).toBe(-1);
	expect(bytes.subarray(0, 4)).toEqual(new Uint8Array([0x61, 0x61, 0x61, 0x61]));
});
