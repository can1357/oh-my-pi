import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import * as path from "node:path";
import packageManifest from "../package.json" with { type: "json" };
import { fastembedRuntimeInstallPlan, prepareWindowsFastembedRuntime } from "../src/core/fastembed-runtime";

function withCudaEnv<T>(value: string | undefined, run: () => T): T {
	const saved = Bun.env.ONNXRUNTIME_NODE_INSTALL_CUDA;
	if (value === undefined) delete Bun.env.ONNXRUNTIME_NODE_INSTALL_CUDA;
	else Bun.env.ONNXRUNTIME_NODE_INSTALL_CUDA = value;
	try {
		return run();
	} finally {
		if (saved === undefined) delete Bun.env.ONNXRUNTIME_NODE_INSTALL_CUDA;
		else Bun.env.ONNXRUNTIME_NODE_INSTALL_CUDA = saved;
	}
}

describe("fastembed runtime", () => {
	// #2389: bundles must carry an installable spec. #3054: preserve FastEmbed's native ORT dependency.
	test("installs an exact FastEmbed version with transitive ORT and arm64 tokenizer bindings", () => {
		const { install, versionKey } = withCudaEnv(undefined, fastembedRuntimeInstallPlan);
		expect(install).toMatchObject({
			dependencies: { fastembed: expect.stringMatching(/^\d+\.\d+\.\d+$/) },
			trustedDependencies: ["onnxruntime-node"],
			overrides: { "@anush008/tokenizers": "0.6.0" },
		});
		expect(install.overrides?.["onnxruntime-node"]).toBeUndefined();
		// #21731: skip the CUDA EP postinstall download for CPU-only hosts.
		expect(install.env).toEqual({ ONNXRUNTIME_NODE_INSTALL_CUDA: "skip" });
		expect(versionKey).toContain("transitive-ort");
		expect(versionKey).toContain("tokenizers-0.6.0");
	});

	test("skips the CUDA download unless the user asks for it", () => {
		expect(withCudaEnv("", fastembedRuntimeInstallPlan).install.env).toEqual({
			ONNXRUNTIME_NODE_INSTALL_CUDA: "skip",
		});
		expect(withCudaEnv("12", fastembedRuntimeInstallPlan).install.env).toEqual({
			ONNXRUNTIME_NODE_INSTALL_CUDA: "12",
		});
	});

	test("Windows preload selects fastembed's ORT DLL before inherited paths", async () => {
		const requireTest = createRequire(import.meta.url);
		const fastembedManifest = requireTest.resolve("fastembed/package.json");
		const fastembedEntry = requireTest.resolve("fastembed");
		const inheritedPath = ["/stale-ort", "/system"].join(path.delimiter);
		const env: NodeJS.ProcessEnv = { PATH: inheritedPath };
		const { ortEntry, ortPackageDir, dllDir } = await prepareWindowsFastembedRuntime({
			fastembedEntry,
			fastembedPackageDir: path.dirname(fastembedManifest),
			arch: "x64",
			env,
		});
		const ortManifest: { version?: unknown } = requireTest(path.join(ortPackageDir, "package.json"));

		expect(ortManifest.version).toBe(packageManifest.peerDependencies["onnxruntime-node"]);
		expect(ortEntry.startsWith(`${ortPackageDir}${path.sep}`)).toBe(true);
		expect(await Bun.file(path.join(dllDir, "onnxruntime.dll")).exists()).toBe(true);
		expect(env.PATH).toBe(`${dllDir}${path.delimiter}${inheritedPath}`);
	});
});
