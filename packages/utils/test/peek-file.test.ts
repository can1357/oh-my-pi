import { afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { peekFile, peekFileEnds, peekFileSync, peekFileTail } from "@oh-my-pi/pi-utils/peek-file";

let tempDir: string;
beforeEach(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-peek-file-"));
});
afterEach(() => fs.rm(tempDir, { recursive: true, force: true }));

async function fixture(length: number, offset = 0) {
	const file = path.join(tempDir, `${length}-${offset}.bin`);
	const content = Uint8Array.from({ length }, (_, index) => (index + offset) % 251);
	await Bun.write(file, content);
	return { file, content };
}

function copy(bytes: Uint8Array) {
	const slice = bytes.slice();
	bytes.fill(0);
	return slice;
}

it("reads the exact header with both APIs and keeps callback copies stable", async () => {
	const { file, content } = await fixture(1024, 71);
	const retained = await peekFile(file, 512, copy);
	const second = await fixture(1024, 103);
	await peekFile(second.file, 512, copy);
	expect(retained).toEqual(content.slice(0, 512));
	expect(peekFileSync(file, 777, copy)).toEqual(content.slice(0, 777));
});

it.each([0, 37, 4096])("reads up to %d bytes ending at EOF", async budget => {
	const { file, content } = await fixture(1024);
	expect(await peekFileTail(file, budget, copy)).toEqual(content.slice(Math.max(0, content.length - budget)));
});

it.each([
	[37, 41],
	[4096, 4096],
	[8, 0],
	[0, 9],
	[511, 512],
	[512, 513],
	[513, 514],
])("reads distinct head and tail windows (%d, %d)", async (headSize, tailSize) => {
	const { file, content } = await fixture(2048, 79);
	const [head, tail] = await peekFileEnds(file, headSize, tailSize, (first, last) => {
		const copies = [first.slice(), last.slice()];
		first.fill(0);
		last.fill(0);
		return copies;
	});
	expect(head).toEqual(content.slice(0, headSize));
	expect(tail).toEqual(content.slice(Math.max(0, content.length - tailSize)));
});

it("returns two empty windows without opening a missing file when both budgets are zero", async () => {
	const missing = path.join(tempDir, "missing.bin");
	const lengths = await peekFileEnds(missing, 0, 0, (head, tail) => [head.length, tail.length]);
	expect(lengths).toEqual([0, 0]);
});
