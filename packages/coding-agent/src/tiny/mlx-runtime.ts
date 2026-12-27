import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getTinyModelsCacheDir, logger, type RuntimeInstallPhase } from "@oh-my-pi/pi-utils";
import { ensureManagedVenv } from "../eval/py/venv";

/** Pinned mlx-lm release; its venv directory is versioned for clean upgrades. */
export const MLX_LM_VERSION = "0.31.3";

/** Directory of the private mlx-lm runtime for the current pinned release. */
export function getTinyMlxRuntimeDir(): string {
	return path.join(path.dirname(getTinyModelsCacheDir()), "tiny-mlx-runtime", `mlx-lm-${MLX_LM_VERSION}`);
}

/** Local weights directory for an MLX Hub repository (`org/name` → `mlx/org--name`). */
export function getTinyMlxModelDir(repo: string): string {
	return path.join(getTinyModelsCacheDir(), "mlx", repo.replace("/", "--"));
}

/**
 * Exists while the last attempt to install the runtime failed. Not versioned: a new mlx-lm
 * pin must not take away the ONNX models downloaded in its place.
 */
function mlxRuntimeFailureFile(): string {
	return path.join(path.dirname(getTinyMlxRuntimeDir()), ".install-failed");
}

/** Whether the last attempt to install the mlx-lm runtime, by any omp process, failed. */
export function tinyMlxRuntimeFailed(): Promise<boolean> {
	return Bun.file(mlxRuntimeFailureFile()).exists();
}

/**
 * Ensure the private mlx-lm venv exists, preferring uv over a compatible system Python.
 * The outcome is recorded for {@link tinyMlxRuntimeFailed}.
 */
export async function ensureTinyMlxRuntime(onPhase?: (phase: RuntimeInstallPhase) => void): Promise<string> {
	const failureFile = mlxRuntimeFailureFile();
	let python: string;
	try {
		python = await ensureManagedVenv(
			{
				dir: getTinyMlxRuntimeDir(),
				marker: ".omp-mlx-lm",
				key: MLX_LM_VERSION,
				python: { min: "3.10", below: "3.14" },
				install: [`mlx-lm==${MLX_LM_VERSION}`],
				label: "mlx-lm",
			},
			onPhase,
		);
	} catch (error) {
		await Bun.write(failureFile, `${error}\n`).catch((writeError: unknown) =>
			logger.warn("tiny-title: could not record the failed MLX install", { error: String(writeError) }),
		);
		throw error;
	}
	await fs.rm(failureFile, { force: true });
	return python;
}
