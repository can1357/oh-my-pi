/**
 * Read CLI command handler.
 *
 * Handles `omp read` — invokes the `read` agent tool against a path/URL and
 * prints the resulting content blocks exactly as the model would receive them
 * (including truncation/limit notices appended by the meta-notice wrapper).
 */
import { getProjectDir } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { ModelRegistry } from "../config/model-registry";
import { Settings } from "../config/settings";
import { initializeWithSettings } from "../discovery";
import { cfgDisasmBackend, installStatus, releaseDatabases, resolveWorkerRuntime } from "../disasm";
import { loadSkills } from "../extensibility/skills";
import { closeDaemonClient } from "../daemon/client";
import { discoverAndLoadMCPTools } from "../mcp/loader";
import { MCPManager } from "../mcp/manager";
import { discoverAuthStorage, loadCliExtensionProviders } from "../sdk";
import type { AuthStorage } from "../session/auth-storage";
import type { ToolSession } from "../tools";
import { parseReadUrlTarget } from "../tools/fetch";
import { wrapToolWithMetaNotice } from "../tools/output-meta";
import { expandFileUrlTarget, ReadTool, splitImageQuestionTarget } from "../tools/read";
import { splitVideoUrlQuestionTarget } from "../utils/video-question";
import { cfgFetchEnabled } from "../tools/settings";
import { renderError } from "../tools/tool-errors";
import { parseXUrl } from "../web/x";

import { cfgDisabledExtensions, cfgExtensions, cfgSkills } from "../extensibility/settings";
import { cfgMcpAllowedServers, cfgMcpEnableProjectConfig } from "../mcp/settings";

export interface ReadCommandArgs {
	path: string;
}

/**
 * `read` may split the input into list entries (`;`, `,`, whitespace) and read each one, so the
 * caller's skills load whenever any entry could be a skill:// URL. Loading them is local and cheap.
 */
const SKILL_URL_RE = /skill:\/\//i;

/**
 * Whether `readPath`, or any entry of a `;` list `read` would split it into, asks a media question or
 * reads an X URL: those resolve models and credentials through a model registry. Over-splitting is
 * harmless here (it only loads the registry), so every `;` part is checked as well as the whole path.
 * The whole path is checked only for questions, whose `?q=` text may hold a `;`: its selectors belong to
 * its parts, and a part's malformed selector is the read's to report.
 * URL questions and X reads need the network; with URL reads off the read tool refuses them, so
 * loading the registry (which may refresh provider catalogs) would only make requests.
 */
export function readNeedsModelRegistry(readPath: string, fetchEnabled: boolean): boolean {
	// A clip window the parser rejects still names a video question; the read reports it. The whole of a `;`
	// list parses as its first URL with later parts' parameters, so its window may clash where no part's does.
	const asksVideoUrlQuestion = (entry: string) => {
		try {
			return splitVideoUrlQuestionTarget(entry) !== null;
		} catch {
			return true;
		}
	};
	const asksQuestion = (entry: string) =>
		splitImageQuestionTarget(expandFileUrlTarget(entry)).question !== undefined ||
		(fetchEnabled && asksVideoUrlQuestion(entry));
	const readsXUrl = (entry: string) => {
		if (!fetchEnabled) return false;
		try {
			const urlTarget = parseReadUrlTarget(entry);
			return urlTarget !== null && parseXUrl(urlTarget.path) !== null;
		} catch {
			return false;
		}
	};
	if (!readPath.includes(";")) return asksQuestion(readPath) || readsXUrl(readPath);
	if (asksQuestion(readPath)) return true;
	return readPath
		.split(";")
		.map(entry => entry.trim())
		.some(entry => entry !== "" && (asksQuestion(entry) || readsXUrl(entry)));
}

export async function runReadCommand(cmd: ReadCommandArgs): Promise<void> {
	if (!cmd.path) {
		process.stderr.write(chalk.red("error: path is required\n"));
		process.exit(1);
	}

	const cwd = getProjectDir();
	const settings = await Settings.init({ cwd });
	// Capability providers (skills, MCP servers, SSH hosts) honor this session's provider switches.
	initializeWithSettings(settings);

	const session: ToolSession = {
		cwd,
		hasUI: false,
		settings,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
	};

	let authStorage: AuthStorage | undefined;
	let mcpManager: MCPManager | undefined;
	let failed = false;

	try {
		if (SKILL_URL_RE.test(cmd.path)) {
			const discovered = await loadSkills({
				...cfgSkills.get(settings),
				cwd,
				disabledExtensions: cfgDisabledExtensions.get(settings),
				extensionRoots: {
					explicit: [],
					mode: "merge",
					configured: cfgExtensions.get(settings),
					configuredLevel: settings.extensionsSourceLevel(),
				},
			});
			session.skills = discovered.skills;
		}

		// MCP servers start only when a read reaches an MCP resource — `mcp://`, a scheme with no
		// registered handler, or a skill:// URL no loaded skill owns — in any list entry.
		MCPManager.setDeferredInstance(async () => {
			authStorage ??= await discoverAuthStorage(undefined, { settings });
			const result = await discoverAndLoadMCPTools(cwd, {
				enableProjectConfig: cfgMcpEnableProjectConfig.get(settings),
				filterExa: true,
				// `omp read` has no Eval prelude, so browser MCP remains available.
				filterBrowser: false,
				allowedServers: cfgMcpAllowedServers.get(settings),
				settings,
				authStorage,
			});
			mcpManager = result.manager;
			session.mcpManager = mcpManager;
			return mcpManager;
		});

		// `read <image|video>?q=<question>` and `read <youtube-url>&q=<question>` delegate to a
		// vision or video model, and X URLs read through Grok's X tools; all need a model registry
		// to resolve models and fetch credentials. The lightweight session above omits it (other
		// reads never touch a model), so build one on demand. Without it, media questions abort
		// with "Model registry is unavailable for image questions." before resolving anything
		// (issue #11338), and X reads report missing xAI credentials.
		if (readNeedsModelRegistry(cmd.path, cfgFetchEnabled.get(settings))) {
			authStorage ??= await discoverAuthStorage(undefined, { settings });
			const modelRegistry = new ModelRegistry(authStorage);
			await modelRegistry.hydrateCredentialScopedModelCaches();
			await loadCliExtensionProviders(modelRegistry, settings, cwd);
			session.modelRegistry = modelRegistry;
		}

		const tool = wrapToolWithMetaNotice(new ReadTool(session));
		const result = await tool.execute("omp-read", { path: cmd.path });

		for (const block of result.content) {
			if (block.type === "text") {
				process.stdout.write(block.text);
				if (!block.text.endsWith("\n")) process.stdout.write("\n");
			} else if (block.type === "image") {
				const decodedBytes = Buffer.from(block.data, "base64").byteLength;
				process.stdout.write(
					chalk.dim(`[image content: ${block.mimeType}, ${decodedBytes} bytes base64-decoded]\n`),
				);
			}
		}
	} catch (err) {
		process.stderr.write(`${chalk.red(renderError(err))}\n`);
		failed = true;
		const backend = cfgDisasmBackend.get(settings);
		if (backend !== undefined && installStatus(backend) !== undefined) {
			// The caller's deadline must not terminate a shared download or release its install lock mid-build.
			try {
				await resolveWorkerRuntime(session, backend);
			} catch (error) {
				process.stderr.write(`${chalk.red(renderError(error))}\n`);
			}
		}
	} finally {
		MCPManager.setDeferredInstance(undefined);
		if (mcpManager) {
			await mcpManager.disconnectAll();
			if (MCPManager.instance() === mcpManager) MCPManager.setInstance(undefined);
		}
		authStorage?.close();
		// Save backend changes and drop host sockets that would keep the event loop alive.
		await releaseDatabases();
		await closeDaemonClient();
	}

	if (failed) process.exit(1);
}
