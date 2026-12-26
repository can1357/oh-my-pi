/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { register } from "../config/registry";

export const cfgSshMultiplexing = register({
	id: "ssh.multiplexing",
	type: "boolean",
	default: true,
	env: "PI_SSH_MULTIPLEXING",
	ui: {
		tab: "tools",
		group: "Execution",
		label: "SSH Multiplexing",
		description:
			"Share one OpenSSH ControlMaster connection per host for ssh:// reads, writes and probes. Disable to pass no ControlMaster/ControlPath/ControlPersist options, so ssh_config (or an ssh wrapper) applies unmodified and every call opens its own connection.",
	},
});
