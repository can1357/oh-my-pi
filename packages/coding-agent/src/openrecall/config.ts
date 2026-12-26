import { homedir } from "node:os";
import { logger } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { OpenRecallClient } from "./client";
import {
	cfgOpenRecallApiKey,
	cfgOpenRecallNamespace,
	cfgOpenRecallPassphraseFile,
	cfgOpenRecallTimeoutMs,
	cfgOpenRecallUrl,
} from "./settings";

export interface OpenRecallConfig {
	url: string;
	namespace: string;
	passphraseFile: string | undefined;
	apiKey: string | undefined;
	timeoutMs: number;
}

function expandHome(path: string): string {
	if (path === "~") return homedir();
	if (path.startsWith("~/")) return `${homedir()}${path.slice(1)}`;
	return path;
}

export function resolveOpenRecallConfig(settings: Settings): OpenRecallConfig {
	const rawPassphraseFile = cfgOpenRecallPassphraseFile.get(settings)?.trim() || undefined;
	return {
		url: cfgOpenRecallUrl.get(settings).trim() || "http://127.0.0.1:8080",
		namespace: cfgOpenRecallNamespace.get(settings).trim() || "user:default",
		passphraseFile: rawPassphraseFile ? expandHome(rawPassphraseFile) : undefined,
		apiKey: cfgOpenRecallApiKey.get(settings)?.trim() || undefined,
		timeoutMs: cfgOpenRecallTimeoutMs.get(settings),
	};
}

async function readPassphrase(config: OpenRecallConfig): Promise<string> {
	const envPassphrase = process.env.OPENRECALL_PASSPHRASE?.trim();
	if (envPassphrase) return envPassphrase;
	if (!config.passphraseFile) {
		throw new Error(
			"OpenRecall passphrase is not configured: set openrecall.passphraseFile (OPENRECALL_PASSPHRASE_FILE) or OPENRECALL_PASSPHRASE.",
		);
	}
	const file = Bun.file(config.passphraseFile);
	if (!(await file.exists())) throw new Error(`OpenRecall passphrase file does not exist: ${config.passphraseFile}`);
	const passphrase = (await file.text()).trim();
	if (!passphrase) throw new Error(`OpenRecall passphrase file is empty: ${config.passphraseFile}`);
	return passphrase;
}

export async function createOpenRecallClient(settings: Settings): Promise<OpenRecallClient> {
	const config = resolveOpenRecallConfig(settings);
	const passphrase = await readPassphrase(config);
	logger.debug("OpenRecall: client ready", {
		url: config.url,
		namespace: config.namespace,
		passphraseFile: config.passphraseFile ?? "(OPENRECALL_PASSPHRASE)",
	});
	return new OpenRecallClient({
		url: config.url,
		namespace: config.namespace,
		passphrase,
		apiKey: config.apiKey,
		timeoutMs: config.timeoutMs,
	});
}
