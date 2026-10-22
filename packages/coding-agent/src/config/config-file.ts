import * as fs from "node:fs";
import * as path from "node:path";
import { OmpErrors, type Type } from "@oh-my-pi/omptype";
import { getAgentDir, isEnoent, logger, stringifyYamlConfig } from "@oh-my-pi/pi-utils";
import { JSONC, YAML } from "bun";
import { writeFileAtomicallySync } from "../utils/atomic-file";
import { isMap, isNode, isScalar, isSeq, parseDocument } from "yaml";

/** Minimal subset of the AJV ConfigSchemaError shape this module actually relies on. */
interface ConfigSchemaError {
	instancePath: string;
	message: string | undefined;
}

/**
 * Module-private cache of JSON → YAML migrations this process already ran.
 * Prevents `ConfigFile.relocate()` / repeated `tryLoad()` calls from re-running
 * the migration over and over on the boot path.
 */
const migratedPaths = new Set<string>();

/** Diagnose failures using source ranges, never JavaScript error call-site coordinates. */
function configErrorLine(content: string, keyPath?: readonly unknown[]): number | undefined {
	try {
		const document = parseDocument(content, { prettyErrors: false });
		let offset: number | undefined;
		if (keyPath) {
			if (document.errors.length > 0) return undefined;
			let node: unknown = document.contents;
			for (const key of keyPath) {
				if (isMap(node)) {
					const pair = node.items.find(item => isScalar(item.key) && item.key.value === key);
					if (!pair) break;
					if (isScalar(pair.key)) offset = pair.key.range?.[0] ?? offset;
					node = pair.value;
				} else if (isSeq(node)) {
					const index = typeof key === "number" ? key : Number(key);
					if (!Number.isInteger(index) || index < 0 || index >= node.items.length) break;
					const item = node.items[index];
					// A schema failure on the element itself must report that element's line.
					const itemOffset = isNode(item) ? item.range?.[0] : undefined;
					if (itemOffset !== undefined) offset = itemOffset;
					node = item;
				} else {
					break;
				}
			}
		} else {
			offset = document.errors[0]?.pos[0];
		}
		if (offset === undefined || !Number.isInteger(offset) || offset < 0 || offset > content.length) {
			return undefined;
		}
		// EOF errors belong to the last content line, not a synthetic line after its final newline.
		const end = Math.min(offset, content.trimEnd().length);
		let line = 1;
		for (let i = 0; i < end; i++) {
			if (content[i] === "\n") line++;
		}
		return line;
	} catch {
		return undefined;
	}
}

function migrationKey(jsonPath: string, ymlPath: string): string {
	return `${jsonPath}\u0000${ymlPath}`;
}

/**
 * Synchronous JSON → YAML migration kept for callers that still want the
 * eager path (settings init, tests that observe migration completion).
 * Idempotent — re-running is a no-op.
 */
function migrateJsonToYml(jsonPath: string, ymlPath: string) {
	const key = migrationKey(jsonPath, ymlPath);
	if (migratedPaths.has(key)) return;
	try {
		if (fs.existsSync(ymlPath)) {
			migratedPaths.add(key);
			return;
		}
		if (!fs.existsSync(jsonPath)) {
			migratedPaths.add(key);
			return;
		}

		const content = fs.readFileSync(jsonPath, "utf-8");
		const parsed = JSONC.parse(content);
		if (!parsed) {
			logger.warn("migrateJsonToYml: invalid json structure", { path: jsonPath });
			migratedPaths.add(key);
			return;
		}
		// The migrated config can carry inline API keys: publish it with
		// owner-only permissions and never leave a half-written file behind.
		writeFileAtomicallySync(ymlPath, stringifyYamlConfig(parsed));
		migratedPaths.add(key);
	} catch (error) {
		logger.warn("migrateJsonToYml: migration failed", { error: String(error) });
	}
}

export type ConfigSchemaSource =
	| { readonly kind: "eager"; readonly schema: Type }
	| { readonly kind: "deferred"; readonly resolve: () => Type };

/**
 * Rewrites the parsed file content before schema validation. A file may spell
 * something the schema cannot express (an enum value the schema does not know
 * yet), and a normalizer may drop it and report what it dropped so the file
 * still loads instead of failing the whole config.
 */
export type ConfigNormalizer = (value: unknown, report: (message: string) => void) => unknown;

export interface IConfigFile<T> {
	readonly id: string;
	readonly schema: Type;
	path?(): string;
	load(): T | null;
	invalidate?(): void;
}

export interface ConfigValidationContext {
	/** Source file path currently being parsed. */
	readonly filePath: string;
	/** Resolve the 1-based source line for a parsed key path in the current file content. */
	lineOf(keyPath?: readonly unknown[]): number | undefined;
}

/** Validation failure carrying the parsed key path so diagnostics can point at its source line. */
export class ConfigValidationError extends Error {
	readonly keyPath?: readonly unknown[];
	constructor(message: string, keyPath?: readonly unknown[]) {
		super(message);
		this.name = "ConfigValidationError";
		this.keyPath = keyPath;
	}
}

export class ConfigError extends Error {
	readonly #message: string;
	readonly filePath?: string;
	readonly line?: number;

	constructor(
		public readonly id: string,
		public readonly schemaErrors: ConfigSchemaError[] | null | undefined,
		public readonly other?: { err: unknown; stage: string },
		filePath?: string,
		line?: number,
	) {
		let messages: string[] | undefined;
		let cause: Error | undefined;
		let klass: string;

		if (schemaErrors) {
			klass = "Schema";
			messages = schemaErrors.map(e => `${e.instancePath || "root"}: ${e.message}`);
		} else if (other) {
			klass = other.stage;
			if (other.err instanceof Error) {
				messages = [other.err.message];
				cause = other.err;
			} else {
				messages = [String(other.err)];
			}
		} else {
			klass = "Unknown";
		}

		const title = `Failed to load config file ${id}, ${klass} error:`;
		let message: string;
		switch (messages?.length ?? 0) {
			case 0:
				message = title.slice(0, -1);
				break;
			case 1:
				message = `${title} ${messages![0]}`;
				break;
			default:
				message = `${title}\n${messages!.map(m => `  - ${m}`).join("\n")}`;
		}

		super(message, { cause });
		this.name = "LoadError";
		this.#message = message;
		this.filePath = filePath;
		this.line = line;
	}

	override get message(): string {
		return this.#message;
	}

	override toString(): string {
		return this.message;
	}
}

export type LoadStatus = "ok" | "error" | "not-found";

export type LoadResult<T> =
	| { value?: null; error: ConfigError; status: "error" }
	| { value: T; warnings: readonly string[]; error?: undefined; status: "ok" }
	| { value?: null; error?: unknown; status: "not-found" };

export class ConfigFile<T> implements IConfigFile<T> {
	readonly #basePath: string;
	readonly #yamlFallbackPath: string | null;
	readonly #jsonMigrationPath: string | null;
	readonly #schemaSource: ConfigSchemaSource;
	#formatPath: string;
	#resolvedSchema?: Type;
	#cache?: LoadResult<T>;
	#auxValidate?: (value: T, context: ConfigValidationContext) => void;
	#normalize?: ConfigNormalizer;

	constructor(
		readonly id: string,
		schema: Type | ConfigSchemaSource,
		configPath: string = path.join(getAgentDir(), `${id}.yml`),
	) {
		this.#schemaSource = typeof schema === "function" ? { kind: "eager", schema } : schema;
		this.#basePath = configPath;
		this.#formatPath = configPath;
		if (configPath.endsWith(".yml")) {
			this.#yamlFallbackPath = `${configPath.slice(0, -4)}.yaml`;
			this.#jsonMigrationPath = `${configPath.slice(0, -4)}.json`;
		} else if (configPath.endsWith(".yaml")) {
			this.#yamlFallbackPath = null;
			this.#jsonMigrationPath = `${configPath.slice(0, -5)}.json`;
		} else if (configPath.endsWith(".json") || configPath.endsWith(".jsonc")) {
			this.#yamlFallbackPath = null;
			// JSON configs are still supported without migration.
			this.#jsonMigrationPath = null;
		} else {
			this.#yamlFallbackPath = null;
			throw new Error(`Invalid config file path: ${configPath}`);
		}
	}

	get schema(): Type {
		if (this.#schemaSource.kind === "eager") return this.#schemaSource.schema;
		if (!this.#resolvedSchema) this.#resolvedSchema = this.#schemaSource.resolve();
		return this.#resolvedSchema;
	}

	/**
	 * Run the JSON → YAML migration synchronously, if applicable. Idempotent.
	 * Sync callers (tests, settings init) hit this implicitly via {@link tryLoad}.
	 */
	#ensureMigrated(): void {
		if (!this.#jsonMigrationPath) return;
		if (this.#yamlFallbackPath && !fs.existsSync(this.#basePath) && fs.existsSync(this.#yamlFallbackPath)) {
			return;
		}
		migrateJsonToYml(this.#jsonMigrationPath, this.#basePath);
	}

	/** Relocate storage while optionally retaining the source configuration format. */
	relocate(configPath?: string, formatPath?: string): ConfigFile<T> {
		if (!configPath || (configPath === this.#basePath && !formatPath)) return this;
		const result = new ConfigFile<T>(this.id, this.#schemaSource, configPath);
		result.#formatPath = formatPath ?? configPath;
		result.#auxValidate = this.#auxValidate;
		result.#normalize = this.#normalize;
		result.#resolvedSchema = this.#resolvedSchema;
		result.#ensureMigrated();
		return result;
	}

	#resolveReadPath(): string {
		if (fs.existsSync(this.#basePath)) {
			return this.#basePath;
		}
		if (this.#yamlFallbackPath && fs.existsSync(this.#yamlFallbackPath)) {
			return this.#yamlFallbackPath;
		}
		return this.#basePath;
	}

	getMtimeMs(): number | null {
		try {
			return fs.statSync(this.#resolveReadPath()).mtimeMs;
		} catch (err) {
			if (isEnoent(err)) return null;
			throw err;
		}
	}

	withValidation(name: string, validate: (value: T, context: ConfigValidationContext) => void): this {
		const prev = this.#auxValidate;
		this.#auxValidate = (value: T, context: ConfigValidationContext) => {
			prev?.(value, context);
			try {
				validate(value, context);
			} catch (error) {
				if (error instanceof ConfigError) {
					if (error.filePath !== undefined) throw error;
					throw new ConfigError(error.id, error.schemaErrors, error.other, context.filePath, error.line);
				}
				const keyPath = error instanceof ConfigValidationError ? error.keyPath : undefined;
				const line = context.lineOf(keyPath);
				throw new ConfigError(
					this.id,
					undefined,
					{ err: error, stage: `Validate(${name})` },
					context.filePath,
					line,
				);
			}
		};
		return this;
	}

	/**
	 * Normalize the parsed file before schema validation. The normalizer may
	 * rewrite the value — a file may spell something the schema cannot express
	 * — and report what it dropped, so the file still loads instead of failing
	 * the whole config. A successful {@link LoadResult} carries those findings.
	 * A failed parse carries none: the findings never leave the parse that
	 * produced them.
	 */
	withNormalization(name: string, normalize: ConfigNormalizer): this {
		const prev = this.#normalize;
		this.#normalize = (value: unknown, report: (message: string) => void) => {
			const normalized = prev ? prev(value, report) : value;
			try {
				return normalize(normalized, report);
			} catch (error) {
				throw new ConfigError(this.id, undefined, { err: error, stage: `Normalize(${name})` });
			}
		};
		return this;
	}

	#storeCache(result: LoadResult<T>): LoadResult<T> {
		this.#cache = result;
		return result;
	}

	#parseContent(content: string): LoadResult<T> {
		// Findings belong to this parse. They are attached only when it
		// succeeds and stored on the cached result, so a later reader of the
		// same load sees them. A file that reports `video` and then fails the
		// schema never publishes that `video` warning.
		const warnings: string[] = [];
		try {
			let parsed: unknown;
			const readPath = this.#resolveReadPath();
			if (this.#formatPath.endsWith(".json") || this.#formatPath.endsWith(".jsonc")) {
				parsed = JSONC.parse(content);
			} else if (this.#formatPath.endsWith(".yml") || this.#formatPath.endsWith(".yaml")) {
				parsed = YAML.parse(content);
			} else {
				throw new Error(`Invalid config file path: ${readPath}`);
			}

			if (this.#normalize) {
				try {
					parsed = this.#normalize(parsed, message => warnings.push(message));
				} catch (error) {
					const wrapped =
						error instanceof ConfigError
							? error
							: new ConfigError(this.id, undefined, { err: error, stage: "Normalize" });
					return this.#storeCache({ error: wrapped, status: "error" });
				}
			}

			const checked = this.schema(parsed);
			if (checked instanceof OmpErrors) {
				const schemaErrors: ConfigSchemaError[] = checked.map(error => ({
					instancePath: error.path.length === 0 ? "root" : error.path.join("."),
					message: error.problem,
				}));
				const line = configErrorLine(content, checked[0]?.path);
				const error = new ConfigError(this.id, schemaErrors, undefined, readPath, line);
				logger.warn("Failed to parse config file", { path: this.path(), error });
				return this.#storeCache({ error, status: "error" });
			}
			const value = checked as T;
			const validationContext: ConfigValidationContext = {
				filePath: readPath,
				lineOf: keyPath => configErrorLine(content, keyPath),
			};
			try {
				this.#auxValidate?.(value, validationContext);
			} catch (error) {
				const wrapped =
					error instanceof ConfigError
						? error.filePath !== undefined
							? error
							: new ConfigError(error.id, error.schemaErrors, error.other, readPath, error.line)
						: new ConfigError(
								this.id,
								undefined,
								{ err: error, stage: "AuxValidate" },
								readPath,
								error instanceof ConfigValidationError ? validationContext.lineOf(error.keyPath) : undefined,
							);
				return this.#storeCache({ error: wrapped, status: "error" });
			}
			return this.#storeCache({ value, warnings, status: "ok" });
		} catch (error) {
			const readPath = this.#resolveReadPath();
			const line = configErrorLine(content);
			logger.warn("Failed to parse config file", { path: this.path(), error });
			return this.#storeCache({
				error: new ConfigError(this.id, undefined, { err: error, stage: "Unexpected" }, readPath, line),
				status: "error",
			});
		}
	}

	tryLoad(): LoadResult<T> {
		if (this.#cache) return this.#cache;
		this.#ensureMigrated();

		let content: string;
		try {
			content = fs.readFileSync(this.#resolveReadPath(), "utf-8");
		} catch (error) {
			if (isEnoent(error)) {
				return this.#storeCache({ status: "not-found" });
			}
			logger.warn("Failed to read config file", { path: this.path(), error });
			return this.#storeCache({
				error: new ConfigError(this.id, undefined, { err: error, stage: "Read" }),
				status: "error",
			});
		}
		return this.#parseContent(content);
	}

	load(): T | null {
		return this.tryLoad().value ?? null;
	}

	path(): string {
		return this.#resolveReadPath();
	}

	invalidate() {
		this.#cache = undefined;
	}
}
