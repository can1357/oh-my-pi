import type { ExtensionDiscoveryOptions } from "../extensibility/extensions/session-discovery";

/** Extension flags of `omp auth-broker` and `omp auth-gateway`, as `omp usage` takes them. */
export interface AuthServiceExtensionFlags {
	/** CLI `-e <path>` extension paths to load. */
	extensions?: string[];
	/** Skip extension discovery; only load explicit `extensions`. */
	noExtensions?: boolean;
}

/**
 * The extensions the broker and the gateway load: installed and project ones as a session discovers them, plus
 * `--extension` files. Ambient hooks stay out, as in `omp usage`: they wrap tool calls, and neither service runs any.
 * An unreadable extension path, a plugin with a malformed manifest or an invalid provider is skipped with a warning,
 * and an extension that fails to load is logged, so one broken extension cannot stop either service.
 */
export function authServiceExtensionDiscovery(
	flags: AuthServiceExtensionFlags,
	allowDiscovery: boolean,
): ExtensionDiscoveryOptions {
	return {
		additionalExtensionPaths: flags.extensions,
		disableExtensionDiscovery: flags.noExtensions || !allowDiscovery,
		includeAmbientHooks: false,
		skipInvalid: true,
	};
}
