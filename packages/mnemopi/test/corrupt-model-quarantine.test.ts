import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { TempDir } from "@oh-my-pi/pi-utils";
import { quarantineCorruptModelFile } from "../src/core/embeddings";

test.each(["corrupt", "unrelated", "missing", "outside"] as const)(
	"quarantine handles %s errors without touching other files",
	async kind => {
		await using root = await TempDir.create();
		await using outside = await TempDir.create();
		const filename = "model_optimized.onnx";
		const file = (kind === "outside" ? outside : root).join(filename);
		if (kind !== "missing") await Bun.write(file, "not a protobuf");
		const message =
			kind === "unrelated"
				? `Model file not found at ${file}`
				: `Load model from ${file} failed:Protobuf parsing failed.`;
		expect(await quarantineCorruptModelFile(message, root.path())).toBe(kind === "corrupt" || kind === "missing");
		expect(await Bun.file(file).exists()).toBe(kind === "unrelated" || kind === "outside");
		if (kind === "corrupt")
			expect(await fs.readdir(root.path())).toEqual([expect.stringMatching(/^model_optimized\.onnx\.corrupt-/)]);
	},
);
