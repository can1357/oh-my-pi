/**
 * Lowercase hex SHA-256 of a file's contents, streamed so large files are never buffered whole.
 * `signal` stops hashing between chunks.
 */
export async function sha256File(filePath: string, signal?: AbortSignal): Promise<string> {
	const hasher = new Bun.CryptoHasher("sha256");
	for await (const chunk of Bun.file(filePath).stream()) {
		signal?.throwIfAborted();
		hasher.update(chunk);
	}
	signal?.throwIfAborted();
	return hasher.digest("hex");
}
