import * as path from "node:path";
import { errorMessage, isEnoent } from "@oh-my-pi/pi-utils";
import { buildOutputValidator } from "../tools/output-schema-validator";
import { assertYieldEnforcesSchema } from "../tools/yield-parameters";
import { CliUsageError } from "./usage-error";

/**
 * Resolve the `--output-schema` value to a schema declaration (JTD or JSON Schema). A trimmed value
 * starting with `{` is inline JSON; anything else is a file path, relative to `baseDir` (the launch
 * directory, read before `--cwd` or the startup chdir moves the process). The schema must be usable,
 * constrain the result, and be enforceable by the yield tool: a headless run has no one to repair a
 * schema the tool would silently relax.
 */
export async function resolveOutputSchema(value: string, baseDir: string): Promise<unknown> {
	const trimmed = value.trim();
	let text = trimmed;
	if (!trimmed.startsWith("{")) {
		const file = path.resolve(baseDir, trimmed);
		try {
			text = await Bun.file(file).text();
		} catch (error) {
			if (isEnoent(error)) throw new CliUsageError(`--output-schema: cannot read ${file}: file not found`);
			throw new CliUsageError(`--output-schema: cannot read ${file}: ${errorMessage(error)}`);
		}
	}
	let schema: unknown;
	try {
		schema = JSON.parse(text);
	} catch (error) {
		throw new CliUsageError(`--output-schema: invalid JSON: ${errorMessage(error)}`);
	}
	const { validator, jsonSchema, error } = buildOutputValidator(schema);
	if (error) throw new CliUsageError(`--output-schema: invalid output schema: ${error}`);
	if (!validator) throw new CliUsageError("--output-schema: the schema does not constrain the result.");
	// The yield tool loosens a schema it cannot build parameters for to an unconstrained object; refuse it here instead.
	if (jsonSchema !== undefined) {
		try {
			assertYieldEnforcesSchema(jsonSchema);
		} catch (cause) {
			throw new CliUsageError(`--output-schema: the yield tool cannot enforce this schema: ${errorMessage(cause)}`);
		}
	}
	return schema;
}
