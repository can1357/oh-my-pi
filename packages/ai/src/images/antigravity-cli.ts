/**
 * Image generation through the Antigravity CLI (`antigravity-cli`): a one-shot
 * `agy acp` session whose only tool is agy's built-in `generate_image`, so
 * inference runs through the official CLI on the plan's image model. agy saves
 * each image into the conversation's brain directory and reports no path over
 * ACP; the images are read back from there, then the conversation is deleted.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { isEnoent, parseImageMetadata, prompt } from "@oh-my-pi/pi-utils";
import { withAuth } from "../auth-retry";
import {
	FINAL_NOTICE,
	mapAgyError,
	quotaNotice,
	rateLimitError,
	spawnAgyAcp,
	writeAgentDefinition,
} from "../providers/antigravity-cli/acp";
import { agyGeminiDir, resolveAgyBinary } from "../providers/antigravity-cli/binary";
import { deleteConversation } from "../providers/antigravity-cli/conversation-store";
import { agyCredentialKey, stageAgyCredentials } from "../providers/antigravity-cli/credentials";
import agentDefinition from "./antigravity-cli-agent.md" with { type: "text" };
import requestTemplate from "./antigravity-cli-request.md" with { type: "text" };
import { emptyUsage, ImageApiError, validateImageInput } from "./shared";
import type { GeneratedImage, ImageGenerationOptions, ImageGenerationRequest, ImageGenerationResult } from "./types";

const AGENT_NAME = "omp-image";

/**
 * Generate (or edit, with `request.inputImages`) images with agy's `generate_image`.
 *
 * # Errors
 * - `ValidationError` for malformed input images.
 * - A 429 `ProviderHttpError` when agy ends the turn on a quota notice, so `withAuth` rotates accounts.
 * - A 401 `ProviderHttpError` when agy rejects the sign-in, so `withAuth` refreshes or rotates accounts.
 * - `ImageApiError` (502) when the turn ends without an image; the message carries agy's reply.
 */
export async function generateAntigravityCliImage(
	model: Model,
	request: ImageGenerationRequest,
	options: ImageGenerationOptions,
): Promise<ImageGenerationResult> {
	for (const image of request.inputImages ?? []) validateImageInput(image);
	return withAuth(options.apiKey, apiKey => runImageSession(model, apiKey, request, options.signal), {
		signal: options.signal,
	});
}

async function runImageSession(
	model: Model,
	apiKey: string,
	request: ImageGenerationRequest,
	signal: AbortSignal | undefined,
): Promise<ImageGenerationResult> {
	const geminiDir = path.join(agyGeminiDir(), agyCredentialKey(apiKey));
	await stageAgyCredentials(apiKey, geminiDir);
	await writeAgentDefinition(geminiDir, AGENT_NAME, agentDefinition);
	const binary = await resolveAgyBinary();
	signal?.throwIfAborted();
	const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-agy-image-"));
	let reply = "";
	const agy = spawnAgyAcp({
		binary,
		agent: AGENT_NAME,
		geminiDir,
		cwd: workDir,
		onUpdate: ({ update }) => {
			if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
				reply += update.content.text;
			}
		},
	});
	const abort = () => agy.close();
	signal?.addEventListener("abort", abort, { once: true });
	let conversationId: string | undefined;
	try {
		// generate_image reads references from disk (`ImagePaths`).
		const imagePaths = await Promise.all(
			(request.inputImages ?? []).map(async (image, index) => {
				const file = path.join(workDir, `input-${index + 1}.${image.mimeType.split("/")[1]}`);
				await Bun.write(file, Uint8Array.fromBase64(image.data));
				return file;
			}),
		);
		await agy.connection.initialize({
			protocolVersion: 1,
			clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
			clientInfo: { name: AGENT_NAME, title: "Host image generation", version: "1" },
		});
		const session = await agy.connection.newSession({ cwd: workDir, mcpServers: [] });
		conversationId = session.sessionId;
		const args = {
			Prompt: request.prompt,
			ImageName: "image",
			...(request.aspectRatio ? { AspectRatio: request.aspectRatio } : {}),
			...(imagePaths.length > 0 ? { ImagePaths: imagePaths } : {}),
		};
		const text = prompt.render(requestTemplate, { count: request.count ?? 1, arguments: JSON.stringify(args) });
		await agy.connection.prompt({ sessionId: conversationId, prompt: [{ type: "text", text }] });
		const images = await readImages(path.join(geminiDir, "antigravity-cli", "brain", conversationId));
		if (images.length > 0) return { images, usage: emptyUsage() };
		const detail = reply.trim();
		const quota = quotaNotice(FINAL_NOTICE, detail);
		if (quota) throw rateLimitError(quota);
		throw new ImageApiError(`${model.provider}/${model.id} returned no image${detail ? `: ${detail}` : ""}`, 502);
	} catch (error) {
		// A killed process rejects the pending ACP call with a transport error; report the abort instead.
		signal?.throwIfAborted();
		throw mapAgyError(error);
	} finally {
		signal?.removeEventListener("abort", abort);
		agy.close();
		await agy.exited;
		await Promise.all([
			fs.rm(workDir, { recursive: true, force: true }),
			conversationId ? deleteConversation(geminiDir, conversationId) : undefined,
		]);
	}
}

/** The images `generate_image` saved into a conversation's brain directory, in file-name order. */
async function readImages(directory: string): Promise<GeneratedImage[]> {
	let names: string[];
	try {
		names = (await fs.readdir(directory, { withFileTypes: true }))
			.filter(entry => entry.isFile())
			.map(entry => entry.name)
			.sort();
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
	const images: GeneratedImage[] = [];
	for (const name of names) {
		const bytes = await Bun.file(path.join(directory, name)).bytes();
		const metadata = parseImageMetadata(bytes);
		if (metadata) images.push({ data: bytes.toBase64(), mimeType: metadata.mimeType });
	}
	return images;
}
