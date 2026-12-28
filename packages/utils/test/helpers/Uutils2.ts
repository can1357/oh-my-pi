export function saveEnv(...keys: string[]): () => void {
	const saved = keys.map(key => [key, process.env[key]] as const);
	return () => {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	};
}

export async function waitForReadyFile(
	file: string,
	child: { exited: Promise<number>; stderr: ReadableStream<Uint8Array> },
) {
	const ready = Bun.file(file);
	let exited: number | undefined;
	void child.exited.then(code => {
		exited = code;
	});
	while (!(await ready.exists())) {
		if (exited !== undefined)
			throw new Error(`Lock holder exited before readiness (${exited}): ${await new Response(child.stderr).text()}`);
		await Bun.sleep(5);
	}
}
