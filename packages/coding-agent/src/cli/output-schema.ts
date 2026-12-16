import { errorMessage } from "@oh-my-pi/pi-utils";
import { buildOutputValidator } from "../tools/output-schema-validator";
import type { Args } from "./args";
import { CliUsageError } from "./usage-error";

/** Exit status of an `--output-schema` run that ended without a valid result. */
export const OUTPUT_SCHEMA_NO_RESULT_EXIT_CODE = 4;

export const OUTPUT_SCHEMA_MODE_REQUIRES_SCHEMA = "--output-schema-mode requires --output-schema.";

/**
 * The `--output-schema` declaration (JTD or JSON Schema) of a launch, or undefined without the flag. A
 * value starting with `{` is inline JSON; anything else is a file path. Print mode delivers the result,
 * so interactive and protocol launches are usage errors, as are a schema that cannot be read or built
 * and one that constrains nothing.
 */
export async function resolveOutputSchema(args: Args, interactive: boolean, protocolMode: boolean): Promise<unknown> {
	if (args.outputSchema === undefined) {
		if (args.outputSchemaMode !== undefined) {
			throw new CliUsageError(OUTPUT_SCHEMA_MODE_REQUIRES_SCHEMA);
		}
		return undefined;
	}
	if (interactive || protocolMode) {
		throw new CliUsageError("--output-schema requires a headless run (--print or --mode text|json).");
	}
	const value = args.outputSchema.trim();
	let text = value;
	if (!value.startsWith("{")) {
		try {
			text = await Bun.file(value).text();
		} catch (error) {
			throw new CliUsageError(`--output-schema: cannot read ${value}: ${errorMessage(error)}`);
		}
	}
	let schema: unknown;
	try {
		schema = JSON.parse(text);
	} catch (error) {
		throw new CliUsageError(`--output-schema: invalid JSON: ${errorMessage(error)}`);
	}
	const { validator, error } = buildOutputValidator(schema);
	if (error) throw new CliUsageError(`--output-schema: invalid output schema: ${error}`);
	if (!validator) throw new CliUsageError("--output-schema: the schema does not constrain the result.");
	return schema;
}
