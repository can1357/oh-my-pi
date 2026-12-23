import { afterEach, describe, expect, it } from "bun:test";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { THREAD_SERVICES } from "../../src/thread/services/index";
import { fileProfileStore } from "../../src/tools/browser/cloud/common";
import { releaseCloudBrowserSessions } from "../../src/tools/browser/cloud/index";
import type { CloudSessionProbe } from "../fixtures/cloud-session-worker";
import { type ServiceWorker, startServiceWorker } from "../helpers/service-worker";

const FIXTURE = new URL("../fixtures/cloud-session-worker.ts", import.meta.url);

/** Steel's sessions API: `create` and `release` answer each request, by its 1-based count. */
function startSteel(
	opts: {
		create?: (n: number) => Response | Promise<Response>;
		release?: (n: number) => Response;
	} = {},
) {
	const releases: string[] = [];
	let creates = 0;
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(req) {
			const { pathname } = new URL(req.url);
			if (pathname === "/v1/sessions") {
				const n = ++creates;
				if (opts.create) return await opts.create(n);
				return Response.json({ id: `s${n}`, websocketUrl: "wss://steel/s", debugUrl: "https://steel/live" });
			}
			const release = /^\/v1\/sessions\/([^/]+)\/release$/.exec(pathname);
			if (!release) return new Response("{}", { status: 404 });
			releases.push(release[1]);
			return opts.release?.(releases.length) ?? Response.json({});
		},
	});
	return {
		baseUrl: `http://127.0.0.1:${server.port}`,
		releases,
		[Symbol.dispose]: () => void server.stop(true),
	};
}

describe("cloud browser sessions of a subagent worker", () => {
	let fixture: ServiceWorker<CloudSessionProbe> | undefined;

	async function startWorker(): Promise<ServiceWorker<CloudSessionProbe>> {
		fixture = await startServiceWorker<CloudSessionProbe>(FIXTURE, [...THREAD_SERVICES]);
		return fixture;
	}

	afterEach(async () => {
		await fixture?.stop();
		fixture = undefined;
		await releaseCloudBrowserSessions();
	});

	it("are released once the worker is gone, and at omp exit when that release failed", async () => {
		using steel = startSteel({
			release: n => (n === 1 ? Response.json({ message: "later" }, { status: 503 }) : Response.json({})),
		});
		const worker = await startWorker();
		expect(await worker.probe.open(steel.baseUrl)).toEqual({ id: "s1", liveView: "https://steel/live" });
		await worker.stop();
		await releaseCloudBrowserSessions();
		expect(steel.releases).toEqual(["s1", "s1"]);
	}, 30_000);

	it("are released when the worker is gone before the vendor answered the create", async () => {
		const respond = Promise.withResolvers<void>();
		const sent = Promise.withResolvers<void>();
		using steel = startSteel({
			async create() {
				sent.resolve();
				await respond.promise;
				return Response.json({ id: "late", websocketUrl: "wss://steel/late" });
			},
		});
		const worker = await startWorker();
		// The call dies with the worker's link.
		const opening = worker.probe.open(steel.baseUrl).catch(() => undefined);
		await sent.promise;
		await worker.stop();
		await opening;
		const exiting = releaseCloudBrowserSessions();
		respond.resolve();
		await exiting;
		expect(steel.releases).toEqual(["late"]);
	}, 30_000);

	it("are released once by the worker itself, and a refused create reaches it as a tool error", async () => {
		using steel = startSteel({
			create: n =>
				n === 1
					? Response.json({ id: "s1", websocketUrl: "wss://steel/s1" })
					: Response.json({ message: "plan limit reached" }, { status: 429 }),
		});
		const worker = await startWorker();
		await worker.probe.open(steel.baseUrl);
		await worker.probe.release();
		expect(steel.releases).toEqual(["s1"]);
		expect(await worker.probe.open(steel.baseUrl)).toEqual({
			toolError: true,
			message: expect.stringContaining("plan limit reached"),
		});
		await worker.stop();
		await releaseCloudBrowserSessions();
		expect(steel.releases).toEqual(["s1"]);
	}, 30_000);

	it("are not created once the worker's caller gave up while the profile was being prepared", async () => {
		using dir = TempDir.createSync("@omp-cloud-worker-");
		const agentDir = getAgentDir();
		setAgentDir(dir.path());
		try {
			await fileProfileStore().add("steel:work", "p1");
			const checked = Promise.withResolvers<void>();
			let ready = false;
			const requests: string[] = [];
			using server = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				fetch(req) {
					const { pathname } = new URL(req.url);
					requests.push(`${req.method} ${pathname}`);
					if (pathname === "/v1/profiles/p1") {
						checked.resolve();
						return Response.json({ id: "p1", status: ready ? "READY" : "UPLOADING" });
					}
					return Response.json({ id: "s1", websocketUrl: "wss://steel/s1" });
				},
			});
			const worker = await startWorker();
			const opening = worker.probe.openThenAbandon(`http://127.0.0.1:${server.port}`);
			await checked.promise;
			await worker.probe.abandon();
			ready = true;
			expect(await opening).toBe(true);
			expect(requests).not.toContain("POST /v1/sessions");
		} finally {
			setAgentDir(agentDir);
		}
	}, 30_000);
});
