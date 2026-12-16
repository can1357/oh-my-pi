import { isEnoent } from "@oh-my-pi/pi-utils";

/** Read a UTF-8 text file, returning `undefined` only when it does not exist. */
export async function readOptionalText(filePath: string): Promise<string | undefined> {
	try {
		return await Bun.file(filePath).text();
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}
