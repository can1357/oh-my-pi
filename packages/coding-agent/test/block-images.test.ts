import { expect, it } from "bun:test";
import { processFileArguments } from "@oh-my-pi/pi-coding-agent/cli/file-processor";
import { TempDir } from "@oh-my-pi/pi-utils";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

it("collects image attachments before the provider-layer filter and still reads text files", async () => {
	using dir = TempDir.createSync("@omp-block-images-");
	const image = dir.join("image.png");
	const text = dir.join("file.txt");
	await Bun.write(image, Buffer.from(PNG, "base64"));
	await Bun.write(text, "Hello, world!");

	const result = await processFileArguments([image, text]);
	expect(result.images).toEqual([expect.objectContaining({ type: "image" })]);
	expect(result.text).toContain("Hello, world!");
});
