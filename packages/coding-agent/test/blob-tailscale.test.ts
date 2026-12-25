import { expect, test } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { LocalBlobBackend } from "../src/blob-broker/broker";
import { compileFakeExecutable } from "./helpers/fake-executable";

interface FunnelFixture {
	backend(project: string): LocalBlobBackend;
	fetch(url: string): Promise<Response>;
}

async function withFunnel(run: (fixture: FunnelFixture) => Promise<void>): Promise<void> {
	await using dir = await TempDir.create("omp-blob-funnel-");
	const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
	const port = reservation.port;
	await reservation.stop(true);
	await compileFakeExecutable(
		dir.path(),
		"tailscale",
		`
try {
	const target = "http://127.0.0.1:" + process.argv[3];
	Bun.serve({
		hostname: "127.0.0.1",
		port: ${port},
		fetch(request, server) {
			const url = new URL(request.url);
			if (url.pathname === "/exit-test-funnel") {
				void server.stop().then(() => process.exit(23));
				return new Response(null, { status: 204 });
			}
			return fetch(target + url.pathname + url.search, { method: request.method, headers: request.headers });
		},
	});
	console.log("https://funnel.test.ts.net:${port}");
} catch (error) {
	console.error("listener already exists for port 443", error);
	process.exit(1);
}
`,
	);
	const fetchFunnel: typeof fetch = Object.assign(
		(input: string | Request | URL, init?: RequestInit) => {
			const url = input instanceof Request ? new URL(input.url) : new URL(input);
			if (url.hostname !== "funnel.test.ts.net") throw new Error(`unexpected fetch: ${url}`);
			return fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, init);
		},
		{ preconnect: fetch.preconnect },
	);
	const backends: LocalBlobBackend[] = [];
	try {
		await run({
			backend(project) {
				const backend = new LocalBlobBackend(
					{
						kind: "tailscale",
						bindHost: "127.0.0.1",
						options: {},
						credentials: {},
						persist: {
							blobsDir: dir.path(),
							indexPath: dir.join(`${project}.json`),
							savingsPath: dir.join(`${project}-savings.jsonl`),
							ttlMs: 0,
						},
					},
					{ fetch: fetchFunnel, spawn: { cwd: dir.path(), env: { ...process.env, PATH: dir.path() } } },
				);
				backends.push(backend);
				return backend;
			},
			fetch: fetchFunnel,
		});
	} finally {
		for (const backend of backends) backend.stop();
	}
}

test("concurrent Tailscale blob units each serve their own bytes through the one Funnel listener", async () => {
	await withFunnel(async funnel => {
		const first = funnel.backend("first");
		const second = funnel.backend("second");
		const [a, b] = await Promise.all([
			first.ensureBlob("same-key", "image/png", () => Uint8Array.of(1)),
			second.ensureBlob("same-key", "image/png", () => Uint8Array.of(2)),
		]);
		if (!a?.url || !b?.url) throw new Error(`expected two publications, got first=${a?.url}, second=${b?.url}`);
		expect(await (await funnel.fetch(a.url)).bytes()).toEqual(Uint8Array.of(1));
		expect(await (await funnel.fetch(b.url)).bytes()).toEqual(Uint8Array.of(2));
		first.stop();
		expect((await funnel.fetch(a.url)).status).toBe(404);
		expect(await (await funnel.fetch(b.url)).bytes()).toEqual(Uint8Array.of(2));
		expect((await second.probePublicHealth()).ok).toBe(true);

		second.stop();
		const reopened = funnel.backend("first");
		expect((await reopened.lookupBlob("same-key"))?.url).toBe(a.url);
		expect(await (await funnel.fetch(a.url)).bytes()).toEqual(Uint8Array.of(1));
	});
});

test("a Funnel exit disables publication in all its units and a new unit can take over", async () => {
	await withFunnel(async funnel => {
		const first = funnel.backend("first");
		const second = funnel.backend("second");
		const [base] = await Promise.all([first.ensureStarted(), second.ensureStarted()]);
		if (!base) throw new Error("Funnel did not start");
		expect((await funnel.fetch(new URL("/exit-test-funnel", base).href)).status).toBe(204);
		await Promise.all([first.died, second.died]);
		expect(await first.ensureBlob("new", "image/png", () => Uint8Array.of(1))).toBeNull();
		expect(await second.ensureBlob("new", "image/png", () => Uint8Array.of(1))).toBeNull();

		const replacement = funnel.backend("replacement");
		const blob = await replacement.ensureLazy("lazy", "image/png", async () => Uint8Array.of(3));
		if (!blob?.url) throw new Error("replacement Funnel did not publish");
		expect(await (await funnel.fetch(blob.url)).bytes()).toEqual(Uint8Array.of(3));
	});
});
