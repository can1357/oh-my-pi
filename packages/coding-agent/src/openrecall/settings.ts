/**
 * Settings declared by the OpenRecall memory backend domain.
 */
import { register } from "../config/registry";

export const cfgOpenRecallUrl = register({
	id: "openrecall.url",
	env: "OPENRECALL_URL",
	type: "string",
	default: "http://127.0.0.1:8080",
	ui: {
		tab: "memory",
		group: "OpenRecall",
		label: "OpenRecall URL",
		description: "OpenRecall server URL used by the shared encrypted memory store",
		condition: "openrecallActive",
	},
});

export const cfgOpenRecallNamespace = register({
	id: "openrecall.namespace",
	env: "OPENRECALL_NAMESPACE",
	type: "string",
	default: "user:default",
	ui: {
		tab: "memory",
		group: "OpenRecall",
		label: "OpenRecall Namespace",
		description: "Encrypted namespace to read and write on the OpenRecall server",
		condition: "openrecallActive",
	},
});

export const cfgOpenRecallPassphraseFile = register({
	id: "openrecall.passphraseFile",
	env: "OPENRECALL_PASSPHRASE_FILE",
	type: "string",
	default: undefined,
	ui: {
		tab: "memory",
		group: "OpenRecall",
		label: "Passphrase File",
		description: "Path to the file holding the OpenRecall namespace passphrase (mode 600 recommended)",
		condition: "openrecallActive",
	},
});

export const cfgOpenRecallApiKey = register({
	id: "openrecall.apiKey",
	env: "OPENRECALL_API_KEY",
	type: "string",
	credential: true,
	default: undefined,
	ui: {
		tab: "memory",
		group: "OpenRecall",
		label: "OpenRecall API Key",
		description: "Optional bearer token for authenticated OpenRecall servers",
		condition: "openrecallActive",
	},
});

export const cfgOpenRecallTimeoutMs = register({
	id: "openrecall.timeoutMs",
	type: "number",
	default: 15_000,
});
