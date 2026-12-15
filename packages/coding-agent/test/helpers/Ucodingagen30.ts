import * as path from "node:path";

const VERSION = "1.0.0";

export async function pluginPackage(dir: string, name: string): Promise<string> {
	const manifest = path.join(dir, "package.json");
	await Bun.write(manifest, JSON.stringify({ name, version: VERSION, omp: { extensions: ["ext.ts"] } }));
	return manifest;
}

export async function declarePlugins(root: string, ...names: string[]): Promise<string> {
	const manifest = path.join(root, "package.json");
	await Bun.write(manifest, JSON.stringify({ dependencies: Object.fromEntries(names.map(name => [name, VERSION])) }));
	return manifest;
}

export async function lockPlugins(root: string, ...names: string[]): Promise<void> {
	const entry = { version: VERSION, enabled: true, enabledFeatures: null };
	const plugins = Object.fromEntries(names.map(name => [name, entry]));
	await Bun.write(path.join(root, "omp-plugins.lock.json"), JSON.stringify({ plugins, settings: {} }));
}

export async function installPlugins(root: string, ...names: string[]): Promise<void> {
	for (const name of names) await pluginPackage(path.join(root, "node_modules", name), name);
}

export async function runBun(args: string[], cwd: string, env?: Record<string, string | undefined>) {
	const child = Bun.spawn([process.execPath, ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const [exitCode, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { exitCode, stdout, stderr };
}
