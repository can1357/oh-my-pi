/** Local N-API addon identity derived from a host platform. */
export interface LocalHostAddon {
	readonly filename: string;
}

/** Resolve the exact filename emitted by the local N-API build. */
export function resolveLocalHostAddon(host: { readonly platform: string; readonly arch: string }): LocalHostAddon {
	return { filename: `pi_natives.${host.platform}-${host.arch}.node` };
}
