import { InternalUrlRouter } from "../internal-urls";
import { sessionResolveContext } from "../internal-urls/context";
import type { ToolSession } from "../tools";
import { resolveReadPath } from "../tools/path-utils";
import { throwIfAborted, ToolError } from "../tools/tool-errors";
import { parseCommandArgs } from "../utils/command-args";
import { normalizePackageRequirements } from "./package-requirements";
import { handleV8UrlRead, readBoundedRegularFile } from "./v8/host-bridge";
import { isAllowedV8InternalReadUrl, isDirectReadableV8Url } from "./v8/url-policy";

const MAX_V8_LOAD_BYTES = 2 * 1024 * 1024;

function assertLocalEvalScriptUrl(file: string): void {
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(file) && !file.startsWith("file://")) {
		throw new ToolError("Eval scripts must be local. Download and inspect remote scripts before executing them.");
	}
}

/** Code-only eval input; standalone percent commands prepare files or dependencies. */
export interface EvalSourceInput {
	language: "py" | "js" | "v8";
	code: string;
}

/** A cell's source bytes and dependency requirements, resolved before execution. */
export interface PreparedEvalSource {
	code: string;
	filename?: string;
	packages?: string[];
	/** An explicit percent-command selection, committed only after successful execution. */
	environment?: "managed" | "project";
}

/**
 * Resolve standalone percent commands without downloads, execution, or source
 * echo. Python only intercepts `%load` (for internal URL paths); its `%pip`
 * runs through the runner's own magic in the kernel's interpreter.
 */
export async function prepareEvalSource(
	input: EvalSourceInput,
	session: ToolSession,
	signal?: AbortSignal,
): Promise<PreparedEvalSource> {
	throwIfAborted(signal);
	const command = /^%(load|pip|bun|environment)(?:[ \t]+([\s\S]*))?$/.exec(input.code.trim());
	if (!command || (input.language === "py" && command[1] !== "load")) return { code: input.code };
	const rawArgs = command[2] ?? "";
	if (/[\r\n]/.test(rawArgs)) {
		throw new ToolError(
			"Use %load, %pip, %bun, and %environment as standalone cells; run subsequent code in another eval call.",
		);
	}
	let args: string[];
	try {
		args = parseCommandArgs(rawArgs, { strict: true });
	} catch (error) {
		throw new ToolError(error instanceof Error ? error.message : String(error));
	}
	if (input.language === "v8" && command[1] !== "load") {
		throw new ToolError("Package and environment commands are not supported in V8 sandbox mode.");
	}
	if (command[1] === "environment") {
		const [environment] = args;
		if (args.length !== 1 || (environment !== "managed" && environment !== "project")) {
			throw new ToolError(
				"Usage: %environment managed|project. Project selection permits project dependency changes.",
			);
		}
		return { code: "", environment };
	}
	if (command[1] === "pip") throw new ToolError("Use %bun add for JavaScript dependencies.");
	if (command[1] === "bun") {
		if (args[0] !== "add" || args.length < 2) {
			throw new ToolError("Usage: %bun add <package requirements...>. Quote requirements containing spaces.");
		}
		return { code: "", packages: normalizePackageRequirements(args.slice(1)) };
	}
	const [file] = args;
	if (args.length !== 1 || !file) throw new ToolError("Usage: %load <script path>. Quote paths containing spaces.");
	let filename: string;
	const router = InternalUrlRouter.instance();
	if (input.language === "v8") {
		const allowedInternal = isAllowedV8InternalReadUrl(file);
		const directPolicy = allowedInternal.allowed ? isDirectReadableV8Url(file, session) : { allowed: false as const };
		if (!directPolicy.allowed) {
			if (!allowedInternal.allowed) {
				assertLocalEvalScriptUrl(file);
			}
			const readTarget = allowedInternal.allowed ? allowedInternal.normalized : file;
			// Authorize and read via ReadTool BEFORE probing the host filesystem with resolveReadPath.
			const code = await handleV8UrlRead(
				readTarget,
				undefined,
				{ session, signal, singlePathOnly: true, rejectDirectory: true },
				MAX_V8_LOAD_BYTES,
			);
			if (allowedInternal.allowed) {
				throwIfAborted(signal);
				return { code, filename: allowedInternal.normalized };
			}
			const resolvedPath = await resolveReadPath(file, session.cwd);
			throwIfAborted(signal);
			return { code, filename: resolvedPath };
		}
		const policy = directPolicy;
		const resolveCtx = sessionResolveContext(session, { signal });
		const target = await router.target(policy.normalized, resolveCtx);
		if (!target || target.kind !== "file" || target.sel) {
			throw new ToolError(
				`Cannot %load ${file} in V8 sandbox: only un-sliced file-backed safe internal URLs (e.g. local://...) are supported.`,
			);
		}
		// Keep the virtual internal URL as V8's filename so host paths never leak into V8 stacks
		// and relative `import "./dep.js"` stays contained inside `local://`.
		try {
			const bounded = await readBoundedRegularFile(target.path, `eval script ${file}`, MAX_V8_LOAD_BYTES, signal);
			if (!bounded.ok) {
				throw new ToolError(`Cannot load eval script ${file}: exceeds ${MAX_V8_LOAD_BYTES} byte limit`);
			}
			const code = bounded.data.toString("utf-8");
			throwIfAborted(signal);
			return { code, filename: policy.normalized };
		} catch (error) {
			if (error instanceof ToolError) throw error;
			throw new ToolError(
				`Cannot load eval script ${file}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	} else if (router.canHandle(file)) {
		filename = await router.requireLocal(file, "load", sessionResolveContext(session, { signal }));
	} else {
		assertLocalEvalScriptUrl(file);
		filename = await resolveReadPath(file, session.cwd);
	}
	let code: string;
	try {
		code = await Bun.file(filename).text();
	} catch (error) {
		throw new ToolError(`Cannot load eval script ${file}: ${error instanceof Error ? error.message : String(error)}`);
	}
	throwIfAborted(signal);
	return { code, filename };
}
