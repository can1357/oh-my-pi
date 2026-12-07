import * as path from "node:path";
// Deep import: the pi-utils barrel loads the host native addon, which is
// absent on cross-compiling release runners.
import { APP_NAME, USER_AGENT, VERSION } from "@oh-my-pi/pi-utils/dirs";
import { embeddedAddonFiles, type NativeEmbedTarget } from "../../natives/scripts/embed-native";
import { author } from "../package.json" with { type: "json" };
import { buildDocsIndexPayload } from "./generate-docs-index";
import { embeddedRelayExtensionFiles } from "./embed-relay-extension";
import { createJsonParsePlugin } from "./json-parse-plugin";
import { createLegacyPiVirtualModulePlugin } from "./legacy-pi-virtual-module";
import { brandWindowsExecutable, type WindowsBranding } from "./windows-branding";

/** Native runtime dependencies always resolved from the on-demand install instead of embedded into compiled binaries. */
export const COMPILED_EXTERNAL_DEPENDENCIES: readonly string[] = Object.freeze([
	"@huggingface/transformers",
	"fastembed",
	"onnxruntime-node",
]);

/** The Bun runtime supports this Android target, but its TypeScript declarations omit it. */
export const ANDROID_COMPILE_TARGET = "bun-linux-arm64-android";

/**
 * Compile targets accepted by the shared coding-agent builder. Current Bun
 * declarations omit its Android target and the existing musl-baseline release
 * target spelling.
 */
export type CodingAgentCompileTarget =
	| Bun.Build.CompileTarget
	| typeof ANDROID_COMPILE_TARGET
	| "bun-linux-x64-musl-baseline";

/** Inputs shared by local and release coding-agent binary builds. */
export interface CodingAgentCompileOptions {
	/** Absolute repository root used for package resolution. */
	readonly repoRoot: string;
	/** Absolute CLI entrypoint. */
	readonly entrypoint: string;
	/** Absolute standalone executable output path. */
	readonly outfile: string;
	/**
	 * Native addon target embedded for the runtime loader to extract; `null`
	 * compiles without one (probe builds that never load the addon).
	 */
	readonly native: NativeEmbedTarget | null;
	/** Optional cross-compilation runtime target. */
	readonly target?: CodingAgentCompileTarget;
	/** Optional unmodified Bun executable used as the standalone runtime template. */
	readonly executablePath?: string;
	/** Match release builds that minify identifiers while retaining names. */
	readonly minifyIdentifiers?: boolean;
	/** Disable Bun's built-in Darwin signing before the caller re-signs. */
	readonly skipBuiltinCodesign?: boolean;
}

/** omp's Windows executable identity, stamped over Bun's. */
const OMP_WINDOWS_BRANDING: WindowsBranding = {
	name: APP_NAME,
	icon: path.join(import.meta.dir, "..", "assets", "omp.ico"),
	title: APP_NAME,
	publisher: author.name,
	version: VERSION,
	description: `${APP_NAME} coding agent`,
	copyright: `Copyright (c) ${author.name}`,
};

/**
 * Compile the coding-agent executable with its legacy Pi compatibility module
 * graph supplied by an in-memory build plugin rather than generated files.
 * Windows executables get omp's icon and version resources in place of Bun's.
 */
export async function compileCodingAgent(options: CodingAgentCompileOptions): Promise<void> {
	const previousCodesignSetting = Bun.env.BUN_NO_CODESIGN_MACHO_BINARY;
	if (options.skipBuiltinCodesign) {
		Bun.env.BUN_NO_CODESIGN_MACHO_BINARY = "1";
	}
	try {
		const output = await Bun.build({
			entrypoints: [options.entrypoint],
			root: options.repoRoot,
			external: [...COMPILED_EXTERNAL_DEPENDENCIES],
			files: {
				...(options.native ? await embeddedAddonFiles(options.native) : {}),
				...(await embeddedRelayExtensionFiles()),
			},
			define: {
				"process.env.PI_COMPILED": JSON.stringify("true"),
				"process.env.PI_DOCS_EMBED": JSON.stringify((await buildDocsIndexPayload()).payload),
			},
			// Precompiled bytecode skips parsing the ~20 MB bundle at boot:
			// `omp --version` 256 ms -> 30 ms on M4 Max (+52 MB binary).
			// Keep import.meta.resolve in bundled dependencies valid under bytecode.
			format: "esm",
			bytecode: true,
			splitting: true,
			// The legacy Pi registry lazily imports every exported module, so side-effect-only
			// modules (e.g. tui `painters/input.ts` and `widgets/input.ts`) become facade chunks
			// holding only identical imports of shared chunks: same content, same hash. Mirror
			// each source path so same-named modules in different directories never collide.
			naming: { chunk: "chunks/[dir]/[name]-[hash].[ext]" },
			minify: {
				identifiers: options.minifyIdentifiers ?? false,
				keepNames: true,
			},
			plugins: [createJsonParsePlugin(), await createLegacyPiVirtualModulePlugin()],
			compile: {
				// Bun's process-wide fetch User-Agent default. Any explicit
				// provider fingerprint (Anthropic/Codex OAuth) still wins.
				execArgv: [`--user-agent=${USER_AGENT}`],
				...(options.executablePath
					? { executablePath: options.executablePath }
					: options.target
						? { target: options.target as Bun.Build.CompileTarget }
						: {}),
				outfile: options.outfile,
				autoloadBunfig: false,
				autoloadDotenv: false,
				autoloadTsconfig: false,
				autoloadPackageJson: false,
			},
			throw: false,
		});
		if (!output.success) {
			throw new Error(`Coding-agent binary bundle failed:\n${output.logs.map(log => log.message).join("\n")}`);
		}
		if (options.target ? options.target.startsWith("bun-windows") : process.platform === "win32") {
			await brandWindowsExecutable(output.outputs[0].path, OMP_WINDOWS_BRANDING);
		}
	} finally {
		if (previousCodesignSetting === undefined) {
			delete Bun.env.BUN_NO_CODESIGN_MACHO_BINARY;
		} else {
			Bun.env.BUN_NO_CODESIGN_MACHO_BINARY = previousCodesignSetting;
		}
	}
}
