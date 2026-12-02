import { isLinuxMusl } from "../packages/natives/native/loader-state.js";

/** Local N-API addon identity derived from a host platform. */
export interface LocalHostAddon {
	readonly filename: string;
}

/** Resolve the exact filename emitted by the local N-API build. */
export function resolveLocalHostAddon(host: { readonly platform: string; readonly arch: string }): LocalHostAddon {
	return { filename: `pi_natives.${host.platform}-${host.arch}.node` };
}

/**
 * Whether the running Bun links musl, read from its ELF interpreter
 * (`/lib/ld-musl-*.so.1`). This is the libc every addon it dlopens must match;
 * OS markers like /etc/alpine-release or an installed musl loader describe the
 * machine, not this process.
 */
export function detectHostMusl(): boolean {
	return isLinuxMusl();
}
