import { afterEach, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

afterEach(() => {
	vi.restoreAllMocks();
});

it("streamed rewrite preserves the saved transcript when a pending write later fails with ENOSPC", async () => {
	using tempDir = TempDir.createSync("@omp-streamed-rewrite-");
	const sessionPath = path.join(tempDir.path(), "session.jsonl");
	const storage = new FileSessionStorage();
	const saved = '{"type":"session","id":"saved"}\n';
	storage.writeTextSync(sessionPath, saved);
	const writeStarted = Promise.withResolvers<void>();
	const completeWrite = Promise.withResolvers<number>();
	const createFile = Bun.file;

	// Hold the first write to the staged `.tmp` file open until the test fails it.
	vi.spyOn(Bun, "file").mockImplementation((input, options) => {
		const file = createFile(input as string, options);
		if (typeof input !== "string" || path.dirname(input) !== tempDir.path() || !input.endsWith(".tmp")) return file;
		const createWriter = file.writer.bind(file);
		vi.spyOn(file, "writer").mockImplementation(writerOptions => {
			const sink = createWriter(writerOptions);
			const write = sink.write.bind(sink);
			vi.spyOn(sink, "write").mockImplementationOnce(chunk => {
				const pending = Promise.resolve(write(chunk)).then(() => completeWrite.promise);
				void pending.catch(() => {});
				writeStarted.resolve();
				return pending;
			});
			return sink;
		});
		return file;
	});

	const outcome = storage.writeLinesAtomic(sessionPath, ['{"type":"session","id":"replacement"}\n']).then(
		() => null,
		error => error,
	);
	await writeStarted.promise;
	completeWrite.reject(Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }));

	expect(await outcome).toMatchObject({ code: "ENOSPC" });
	expect(await Bun.file(sessionPath).text()).toBe(saved);
});
