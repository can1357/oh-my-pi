import { expect, test } from "bun:test";
import { getBlob, registerBlob, releaseBlob } from "@oh-my-pi/pi-tui/native/blobs";

const blobsModule = new URL("../../src/native/blobs.ts", import.meta.url).href;

test("each registration holds an independent reference", () => {
	const bytes = Buffer.from("omp-blob-reference-count-test");
	const id = registerBlob(bytes, "image/png");
	try {
		expect(registerBlob(bytes, "image/png")).toBe(id);
		releaseBlob(id);
		expect(getBlob(id)?.bytes).toEqual(bytes);
	} finally {
		releaseBlob(id);
		releaseBlob(id);
	}
	expect(getBlob(id)).toBeUndefined();
});

test("cache pressure evicts the least recently used unheld blobs but not held ones", () => {
	const script = `
		import { cacheBlob, getBlob, registerBlob } from ${JSON.stringify(blobsModule)};
		const size = 8 * 1024 * 1024;
		const ids = [];
		for (let i = 0; i < 35; i++) {
			const bytes = Buffer.alloc(size, i);
			ids.push(i === 0 ? registerBlob(bytes, "image/png") : cacheBlob(bytes, "image/png"));
		}
		const live = ids.filter(id => getBlob(id) !== undefined).length;
		console.log(JSON.stringify({
			live,
			held: getBlob(ids[0]) !== undefined,
			evicted: ids.slice(1, 4).every(id => getBlob(id) === undefined),
			newest: getBlob(ids[34]) !== undefined,
		}));
	`;
	const proc = Bun.spawnSync([process.execPath, "--no-env-file", "--no-install", "--eval", script], {
		cwd: import.meta.dir,
	});
	expect(proc.exitCode, proc.stderr.toString()).toBe(0);
	expect(JSON.parse(proc.stdout.toString())).toEqual({ live: 32, held: true, evicted: true, newest: true });
}, 30_000);
