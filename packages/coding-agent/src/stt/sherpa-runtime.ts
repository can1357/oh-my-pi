import { createRequire } from "node:module";
import * as path from "node:path";
import {
	ensureRuntimeInstalled,
	getTinyModelsCacheDir,
	isRuntimeInstalled,
	resolveRuntimeModule,
	type RuntimeInstallPhase,
} from "@oh-my-pi/pi-utils";
import type { SpeechDetector } from "./endpointer";

/** Native speech package installed by the shared STT runtime loader. */
export const SHERPA_PACKAGE = "sherpa-onnx-node";
/** Pinned speech runtime version shared by installation and cache paths. */
export const SHERPA_VERSION = "2.0.3";

/**
 * `sherpa-onnx-node@2.0.3`'s per-platform optional dependencies, which carry the
 * native addon; bun installs only the one matching this host.
 */
const SHERPA_PLATFORM_PACKAGES = new Set([
	"sherpa-onnx-darwin-arm64",
	"sherpa-onnx-darwin-x64",
	"sherpa-onnx-linux-arm64",
	"sherpa-onnx-linux-x64",
	"sherpa-onnx-win-arm64",
	"sherpa-onnx-win-ia32",
	"sherpa-onnx-win-x64",
]);

/**
 * Packages whose manifests mark the runtime complete: the wrapper plus this host's
 * native package, so a partial install missing the addon reinstalls instead of
 * being trusted. Hosts without a published native package probe the wrapper only.
 */
function sherpaProbePackages(): string[] {
	const native = `sherpa-onnx-${process.platform === "win32" ? "win" : process.platform}-${process.arch}`;
	return SHERPA_PLATFORM_PACKAGES.has(native) ? [SHERPA_PACKAGE, native] : [SHERPA_PACKAGE];
}

interface SherpaOfflineResult {
	text?: string;
}

interface SherpaOfflineStream {
	acceptWaveform(audio: { samples: Float32Array; sampleRate: number }): void;
}

interface SherpaOfflineConfig {
	modelConfig: {
		transducer: { encoder: string; decoder: string; joiner: string };
		tokens: string;
		modelType: string;
		numThreads: number;
		provider: string;
		debug: number;
	};
	decodingMethod: string;
}

/** A sherpa-onnx recognizer instance used by the STT worker. */
export interface SherpaOfflineRecognizer {
	createStream(): SherpaOfflineStream;
	decodeAsync(stream: SherpaOfflineStream): Promise<SherpaOfflineResult>;
}

export interface SherpaOnlineStream {
	acceptWaveform(audio: { samples: Float32Array; sampleRate: number }): void;
	inputFinished(): void;
}

/** The synchronous online API runs only inside the STT subprocess. */
export interface SherpaOnlineRecognizer {
	createStream(): SherpaOnlineStream;
	isReady(stream: SherpaOnlineStream): boolean;
	decode(stream: SherpaOnlineStream): void;
	getResult(stream: SherpaOnlineStream): { text: string };
	isEndpoint(stream: SherpaOnlineStream): boolean;
	reset(stream: SherpaOnlineStream): void;
}

/** Silero voice activity detector settings (durations in seconds). */
export interface SherpaVadConfig {
	sileroVad: {
		model: string;
		threshold: number;
		minSilenceDuration: number;
		minSpeechDuration: number;
		windowSize: number;
		maxSpeechDuration: number;
	};
	sampleRate: number;
	numThreads: number;
	provider: string;
	debug: number;
}

/** The native sherpa-onnx module surface used by the STT worker. */
export interface SherpaRuntime {
	OfflineRecognizer: {
		createAsync(config: SherpaOfflineConfig): Promise<SherpaOfflineRecognizer>;
	};
	OnlineRecognizer: new (config: SherpaOfflineConfig & { enableEndpoint: boolean }) => SherpaOnlineRecognizer;
	/** `bufferSizeInSeconds` bounds the detector's internal sample ring. */
	Vad: new (config: SherpaVadConfig, bufferSizeInSeconds: number) => SpeechDetector;
}

/** Directory of the pinned native runtime in the shared version-keyed cache. */
function sherpaRuntimeDir(): string {
	return path.join(path.dirname(getTinyModelsCacheDir()), "stt-runtime", `sherpa-${SHERPA_VERSION}`);
}

/**
 * Whether the pinned native runtime is already installed: the same probe manifests `ensureRuntimeInstalled` checks,
 * without installing anything. A background warm-up asks this first so it never reaches the network to install.
 */
export async function isSherpaRuntimeInstalled(): Promise<boolean> {
	return isRuntimeInstalled(sherpaRuntimeDir(), sherpaProbePackages());
}

/**
 * Install the pinned native runtime on first use in both source/npm and compiled
 * builds. Reuse the shared version-keyed cache; native libraries resolve relative
 * to the installed wrapper without a module-resolver patch.
 */
export async function loadSherpaRuntime(
	onPhase?: (phase: RuntimeInstallPhase) => void,
	options: { cacheOnly?: boolean } = {},
): Promise<SherpaRuntime> {
	let runtimeDir: string;
	if (options.cacheOnly) {
		runtimeDir = sherpaRuntimeDir();
		if (!(await isRuntimeInstalled(runtimeDir, sherpaProbePackages()))) {
			throw new Error(
				`Unable to load ${SHERPA_PACKAGE}@${SHERPA_VERSION}: runtime is not installed at ${runtimeDir}`,
			);
		}
	} else {
		runtimeDir = await ensureRuntimeInstalled({
			runtimeDir: sherpaRuntimeDir(),
			install: { dependencies: { [SHERPA_PACKAGE]: SHERPA_VERSION } },
			probePackage: sherpaProbePackages(),
			onPhase,
		});
	}
	const nodeModules = path.join(runtimeDir, "node_modules");
	const entry = resolveRuntimeModule(nodeModules, SHERPA_PACKAGE);
	if (!entry) throw new Error(`Unable to resolve ${SHERPA_PACKAGE} in runtime at ${nodeModules}`);
	const runtime: SherpaRuntime = createRequire(entry)(entry);
	return runtime;
}
