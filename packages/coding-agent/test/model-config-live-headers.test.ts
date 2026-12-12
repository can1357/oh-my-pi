import { afterEach, describe, expect, it } from "bun:test";
import {
	createConfigHeaderResolver,
	invalidateAllCommandConfigs,
} from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";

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
		const command =
			process.platform === "win32"
				? `!${JSON.stringify(process.execPath)} -e ${JSON.stringify('setTimeout(() => process.stdout.write("token"), 150)')}`
				: "!sleep 0.15; printf %s token";
		const resolver = createConfigHeaderResolver([{ Authorization: command }]);
		let timerFired = false;
		const timer = setTimeout(() => {
			timerFired = true;
		}, 20);

		const pending = resolver?.();
		// Real time is intentional: fake timers cannot detect event-loop blocking
		// by a synchronous child-process API, which is the regression under test.
		await Bun.sleep(50);
		expect(timerFired).toBe(true);
		expect(await pending).toEqual({ Authorization: "token" });
		clearTimeout(timer);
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
