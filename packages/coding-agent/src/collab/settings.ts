/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { register } from "../config/registry";
import { DEFAULT_RELAY_URL } from "./protocol";

// Collab
export const cfgCollabRelayUrl = register({
	id: "collab.relayUrl",
	type: "string",
	default: DEFAULT_RELAY_URL,
	ui: {
		tab: "interaction",
		group: "Collab",
		label: "Relay URL",
		description: "Relay used by /collab (wss://host[:port])",
	},
});

export const cfgCollabWebUrl = register({
	id: "collab.webUrl",
	type: "string",
	default: "",
	ui: {
		tab: "interaction",
		group: "Collab",
		label: "Web UI URL",
		description:
			"Browser UI used by /collab links; empty derives from collab.relayUrl. Plain HTTP pages and plain WebSocket relays are browser-compatible only on localhost.",
	},
});

export const cfgCollabDisplayName = register({
	id: "collab.displayName",
	type: "string",
	default: "",
	ui: {
		tab: "interaction",
		group: "Collab",
		label: "Display Name",
		description: "Name shown to other collab participants (default: OS username)",
	},
});

export const cfgCollabAutoStart = register({
	id: "collab.autoStart",
	type: "enum",
	values: ["off", "view", "control"] as const,
	default: "off",
	ui: {
		tab: "interaction",
		group: "Collab",
		label: "Auto Start",
		description:
			"Host every interactive session via collab.relayUrl as it starts and publish it to the local registry (omp collab list); rooms rotate on session switch",
		options: [
			{ value: "off", label: "Off", description: "Share only when /collab is run" },
			{
				value: "view",
				label: "View",
				description: "Auto-host; the registry hands out view-only links (omp collab link --view)",
			},
			{
				value: "control",
				label: "Control",
				description: "Auto-host; the registry hands out control links that can prompt the session",
			},
		],
	},
});

export const cfgCollabRpcAutoStart = register({
	id: "collab.rpcAutoStart",
	type: "enum",
	values: ["off", "view", "control"] as const,
	default: "off",
	ui: {
		tab: "interaction",
		group: "Collab",
		label: "Auto Start (RPC)",
		description:
			"Host sessions running in --mode rpc / rpc-ui via collab.relayUrl; separate from collab.autoStart so interactive-mode auto-hosting never silently opens rooms in RPC embedders, SDK hosts, or orchestrators",
		options: [
			{ value: "off", label: "Off", description: "RPC sessions never self-host" },
			{ value: "view", label: "View", description: "Guests can watch but not drive" },
			{ value: "control", label: "Control", description: "Guests get full control" },
		],
	},
});
