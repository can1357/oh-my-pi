import { isEnoent } from "@oh-my-pi/pi-utils";
import { buildOutputValidator } from "../tools/output-schema-validator";
import { CliUsageError } from "./usage-error";

/**
 * Resolve the `--output-schema` value to a schema declaration (JTD or JSON Schema). A trimmed value
 * starting with `{` is inline JSON; anything else is a file path. The schema must be usable and
 * constrain the result: a headless run has no one to repair a schema the yield tool cannot enforce.
 */
export async function resolveOutputSchema(value: string): Promise<unknown> {
	const trimmed = value.trim();
	let text = trimmed;
	if (!trimmed.startsWith("{")) {
		try {
			text = await Bun.file(trimmed).text();
		} catch (error) {
			if (isEnoent(error)) throw new CliUsageError(`--output-schema: cannot read ${trimmed}: file not found`);
			throw new CliUsageError(`--output-schema: cannot read ${trimmed}: ${(error as Error).message}`);
		}
	}
	let schema: unknown;
	try {
		schema = JSON.parse(text);
	} catch (error) {
		throw new CliUsageError(`--output-schema: invalid JSON: ${(error as Error).message}`);
	}
	const { validator, error } = buildOutputValidator(schema);
	if (error) throw new CliUsageError(`--output-schema: invalid output schema: ${error}`);
	if (!validator) throw new CliUsageError("--output-schema: the schema does not constrain the result.");
	return schema;
}
