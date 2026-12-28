import * as path from "node:path";
import { getAgentDbPath, MAIN_CONFIG_FILENAMES, ompEnvFiles } from "@oh-my-pi/pi-utils";
import type { Settings } from "./settings";

/**
 * Every file the operator's own settings and model providers are read from, now or at the next launch, whether or not
 * it exists: the global config with the older files omp migrates into it, the `--config` overlays, the models config
 * (`modelsConfigPath` and the agent directory's) in each format omp reads, and omp's own `.env` files. No project file
 * is one, unless the operator named it as an overlay.
 */
export function operatorFiles(settings: Settings, modelsConfigPath: string): string[] {
	const agentDir = settings.getAgentDir();
	const models = [modelsConfigPath, path.join(agentDir, "models.yml")].map(file =>
		file.slice(0, file.length - path.extname(file).length),
	);
	return [
		...[...MAIN_CONFIG_FILENAMES, "settings.json", ".env"].map(name => path.join(agentDir, name)),
		getAgentDbPath(agentDir),
		...settings.getConfigFiles(),
		...models.flatMap(stem => [`${stem}.yml`, `${stem}.yaml`, `${stem}.json`]),
		modelsConfigPath,
		...ompEnvFiles,
	];
}
