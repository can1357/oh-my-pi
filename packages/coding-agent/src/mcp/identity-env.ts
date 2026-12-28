/** The selected environment variable names compare case-insensitively on Windows. */
export function mcpIdentityEnvNames(names: readonly string[] | undefined): Set<string> | undefined {
	if (!names?.length) return undefined;
	return new Set(process.platform === "win32" ? names.map(name => name.toUpperCase()) : names);
}
