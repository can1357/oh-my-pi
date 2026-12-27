import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import {
	createConfigHeaderResolver,
	invalidateAllCommandConfigs,
} from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { TempDir } from "@oh-my-pi/pi-utils";

afterEach(() => {
	delete process.env.OMP_TEST_LIVE_KEY;
	invalidateAllCommandConfigs();
});

describe("async config header materialization", () => {
	it("cancels while a header source remains pending instead of returning missing headers", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<Record<string, string>>();
		const resolver = createConfigHeaderResolver([
			async () => {
				started.resolve();
				return release.promise;
			},
		])!;
		const controller = new AbortController();
		const pending = resolver(controller.signal);
		try {
			await started.promise;
			controller.abort();
			await expect(pending).rejects.toMatchObject({ name: "AbortError" });
		} finally {
			release.resolve({ Authorization: "too late" });
		}
	});

	it("merges nested resolvers in source order, applies authHeader last and re-reads env values per request", async () => {
		process.env.OMP_TEST_LIVE_KEY = "v1";
		const inner = createConfigHeaderResolver([{ "X-Tenant": "old", "X-Keep": "k", Authorization: "wrong" }]);
		const outer = createConfigHeaderResolver([inner, { "X-Tenant": "new", "X-Dyn": "OMP_TEST_LIVE_KEY" }], {
			authHeader: true,
			apiKeyConfig: "OMP_TEST_LIVE_KEY",
		})!;

		expect(await outer()).toEqual({ "X-Tenant": "new", "X-Keep": "k", "X-Dyn": "v1", Authorization: "Bearer v1" });
		process.env.OMP_TEST_LIVE_KEY = "v2";
		expect(await outer()).toMatchObject({ "X-Dyn": "v2", Authorization: "Bearer v2" });
	});

	it("does not block timers while a command-backed header resolves", async () => {
		using dir = TempDir.createSync("omp-live-headers-");
		const started = path.join(dir.path(), "started");
		const gate = path.join(dir.path(), "gate");
		// The command ends only once this process, while it waits, has seen it start and opened the gate. A blocked
		// event loop never gets there: the command then dies at its own deadline and yields no header.
		const resolver = createConfigHeaderResolver([
			{
				Authorization: `!: > '${started}'; while [ ! -e '${gate}' ]; do sleep 0.01; done; printf %s token`,
			},
		]);

		const pending = resolver?.();
		while (!(await Bun.file(started).exists())) await Bun.sleep(5);
		await Bun.write(gate, "");
		expect(await pending).toEqual({ Authorization: "token" });
	});

	it("resolves a deeply composed parent-child chain once per layer", async () => {
		let baseReads = 0;
		let resolver = createConfigHeaderResolver([async () => ({ "X-Base": String(++baseReads) })]);
		for (let i = 0; i < 64; i++) resolver = createConfigHeaderResolver([resolver, { [`X-L${i}`]: String(i) }]);

		const headers = await resolver?.();
		expect(Object.keys(headers ?? {})).toHaveLength(65);
		expect(headers).toMatchObject({ "X-Base": "1", "X-L63": "63" });
		expect(baseReads).toBe(1);
	});
});
