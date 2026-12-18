/**
 * Environment for child Lightpanda processes (the CDP server).
 *
 * Keeps unrelated session credentials and proxy settings out of the browser process.
 * Only allow-listed vars are inherited; `PATH` is omitted because the executable path is absolute.
 */
export function lightpandaEnvironment(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const key of ["HOME", "TMPDIR", "SSL_CERT_FILE", "SSL_CERT_DIR"]) {
		const value = process.env[key];
		if (value !== undefined) env[key] = value;
	}
	env.LIGHTPANDA_DISABLE_TELEMETRY = "true";
	return env;
}
