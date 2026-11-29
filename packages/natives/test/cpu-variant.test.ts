/**
 * The loader resolves the x64 CPU variant in every context that loads the addon, including Bun workers where
 * spawning `sysctl` to detect AVX2 is unreliable. The first resolution is cached in a private env key that
 * workers and subprocesses inherit; `PI_NATIVE_VARIANT` always wins and is never cached.
 */
import { describe, expect, it } from "bun:test";
import { getAddonFilenames, selectCpuVariant } from "../native/loader-state.js";

const CACHE_KEY = "__PI_NATIVE_VARIANT_CACHE";

describe("CPU variant resolution across worker contexts", () => {
	it.each([
		["returns the cached variant without re-detecting", null, "modern", false, "modern", "cache", false],
		["surfaces a fresh detection for the caller to cache", null, undefined, true, "modern", "detect", true],
		[
			"falls back to baseline when detection fails, still caching",
			null,
			undefined,
			false,
			"baseline",
			"detect",
			true,
		],
		// The user may toggle the override per invocation; children re-evaluate it themselves.
		[
			"honors the override over cache and detection, uncached",
			"baseline",
			"modern",
			true,
			"baseline",
			"override",
			false,
		],
		["ignores garbage override and cache values", "garbage", "also-garbage", true, "modern", "detect", true],
	] as const)("%s", (_label, override, cached, avx2, variant, source, caches) => {
		let detectorCalls = 0;
		const result = selectCpuVariant({
			arch: "x64",
			override: override as "modern" | "baseline" | null,
			env: cached ? { [CACHE_KEY]: cached } : {},
			detectAvx2: () => {
				detectorCalls++;
				return avx2;
			},
		});
		expect(result).toMatchObject({ variant, source });
		expect(result.cacheEnvKey).toBe(caches ? CACHE_KEY : undefined);
		expect(result.cacheEnvValue).toBe(caches ? variant : undefined);
		if (source !== "detect") expect(detectorCalls).toBe(0);
	});

	it("returns variant=null for non-x64 architectures and never emits a cache entry", () => {
		for (const arch of ["arm64", "ia32", "ppc64"]) {
			const result = selectCpuVariant({ arch, override: null, env: {}, detectAvx2: () => true });
			expect(result).toMatchObject({ variant: null, source: "non-x64" });
			expect(result.cacheEnvKey).toBeUndefined();
		}
	});

	it("puts modern ahead of baseline for a worker whose own detector fails once the cache says modern", () => {
		const { variant } = selectCpuVariant({
			arch: "x64",
			override: null,
			env: { [CACHE_KEY]: "modern" },
			detectAvx2: () => false,
		});
		const filenames = getAddonFilenames({ tag: "darwin-x64", arch: "x64", variant });
		expect(filenames[0]).toBe("pi_natives.darwin-x64-modern.node");
		expect(filenames).toContain("pi_natives.darwin-x64-baseline.node");
	});
});
