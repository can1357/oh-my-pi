import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { GeneratedImage } from "@oh-my-pi/pi-ai/images";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import type { ProviderConfig } from "@oh-my-pi/pi-coding-agent";
import { logger, parseImageMetadata, prompt } from "@oh-my-pi/pi-utils";
import {
	accountsForRequest,
	clearAccountFailure,
	ensureAccounts,
	isAccountCooling,
	markAccountFailure,
	markAccountUsed,
} from "./accounts";
import { runAgy } from "./cli";
import { accountsAdvertising, cost, imageChatModel, imageModel } from "./catalog";
import { isAuthFailure, isRateLimited } from "./errors";
import imageRequestTemplate from "./image-request.md" with { type: "text" };
import { stageImage } from "./media";
import { runCli } from "./native";
import { invalidateUsage, rankAccounts, rateLimitDelay } from "./usage";

async function generatedImage(brain: string): Promise<GeneratedImage> {
	const files = await fs.readdir(brain, { withFileTypes: true });
	for (const file of files) {
		if (!file.isFile() || !/\.(png|jpe?g|webp|gif)$/i.test(file.name)) continue;
		const bytes = await Bun.file(path.join(brain, file.name)).bytes();
		const metadata = parseImageMetadata(bytes);
		if (!metadata?.width || !metadata.height) continue;
		return { data: bytes.toBase64(), mimeType: metadata.mimeType, size: `${metadata.width}x${metadata.height}` };
	}
	throw new Error("generate_image returned no valid image.");
}

export const generateImage: NonNullable<ProviderConfig["generateImage"]> = async (model, request, options) => {
	if (model.id !== imageModel) throw new Error(`Unsupported image model: ${model.id}.`);
	if (!request.prompt.trim()) throw new Error("Describe the image to generate.");
	if ((request.count ?? 1) !== 1) throw new Error("agy supports one image per request.");
	const { signal, apiKey } = options;
	signal?.throwIfAborted();
	const all = await ensureAccounts();
	if (!all.length) throw new Error("Open /login and choose Antigravity (agy) to generate images.");
	const ready = await accountsForRequest(undefined, undefined, "gemini");
	const effort = "low";
	const eligible = await accountsAdvertising(ready, imageChatModel, effort, signal);
	if (ready.length && !eligible.length)
		throw new Error("No eligible Antigravity account advertises the image driver.");
	const fallback = eligible.length > 1 ? await rankAccounts(eligible, imageChatModel, signal) : eligible;
	const isResolver = typeof apiKey === "function";
	if (!isResolver && !fallback.length) {
		throw new ProviderHttpError("429 RESOURCE_EXHAUSTED. Antigravity image generation is unavailable.", 429, {
			code: "rate_limit",
		});
	}
	const errors: Error[] = [];
	const attempted = new Set<string>();
	let lastError: Error | undefined;
	let previousKey: string | undefined;
	let directory: string | undefined;
	try {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "agy-image-"));
		const paths: string[] = [];
		for (const image of request.inputImages ?? []) paths.push(await stageImage(directory, paths.length, image));
		const args = {
			ImageName: "image",
			Prompt: request.prompt,
			AspectRatio: request.aspectRatio,
			ImagePaths: paths?.length ? paths : undefined,
		};
		const text = prompt.render(imageRequestTemplate, {
			arguments: JSON.stringify(args),
			imageSize: request.imageSize,
		});
		const maxAttempts = all.length + (isResolver ? 2 : 0);
		for (let attempt = 0; attempt < maxAttempts; attempt++) {
			signal?.throwIfAborted();
			let selectedId: string | undefined;
			let resolvedKey: string | undefined;
			if (isResolver) {
				const selected = await apiKey({ error: lastError, lastChance: attempt > 0, signal, previousKey });
				if (typeof selected === "string") resolvedKey = selected;
				else if (selected) {
					resolvedKey = selected.apiKey;
					selectedId = selected.oauthIdentity?.accountId;
				}
				if (!selected) break;
			}
			let account = selectedId ? eligible.find(item => item.id === selectedId) : undefined;
			if (selectedId && !account) {
				if (ready.some(item => item.id === selectedId))
					throw new Error("The selected Antigravity account does not advertise the image driver.");
				lastError = all.some(item => item.id === selectedId)
					? new Error("429 RESOURCE_EXHAUSTED.")
					: new Error("The selected Antigravity account is not linked.");
				continue;
			}
			if (!account) {
				account = fallback.find(item => !attempted.has(item.id));
			} else if (attempted.has(account.id)) {
				lastError = new Error("Antigravity selected an already-failed account.");
				continue;
			}
			if (!account) break;
			attempted.add(account.id);
			if (await isAccountCooling(account.id, "gemini")) {
				lastError = new Error("429 RESOURCE_EXHAUSTED.");
				continue;
			}
			let session: string | undefined;
			let response = "";
			let succeeded = false;
			let toolStarted = false;
			try {
				const result = await runCli({
					account,
					cwd: directory,
					prompt: text,
					model: imageChatModel,
					effort,
					signal,
					onText(delta) {
						response += delta;
					},
					onSession(value) {
						if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value))
							throw new Error("Invalid image conversation ID.");
						session = value;
					},
					onImageTool(state) {
						toolStarted = true;
						if (state === "completed") succeeded = true;
					},
				});
				if (!session || session !== result.sessionId || !succeeded) {
					throw new Error(`generate_image failed. ${response.trim().slice(0, 400)}`);
				}
				const image = await generatedImage(path.join(account.home, ".gemini", "antigravity-cli", "brain", session));
				signal?.throwIfAborted();
				await clearAccountFailure(account.id, "gemini");
				markAccountUsed(account.id);
				const u = result.usage;
				return {
					images: [image],
					usage: {
						input: u?.inputTokens ?? 0,
						output: u?.outputTokens ?? 0,
						cacheRead: u?.cachedReadTokens ?? 0,
						cacheWrite: u?.cachedWriteTokens ?? 0,
						totalTokens: u?.totalTokens ?? 0,
						reasoningTokens: u?.thoughtTokens,
						tokensMissing: !u,
						cost: { ...cost, total: 0 },
					},
				};
			} catch (error) {
				if (signal?.aborted) throw error;
				const failure = error instanceof Error ? error : new Error(String(error));
				if (isRateLimited(failure)) {
					invalidateUsage(account.id);
					const delay =
						(await rateLimitDelay(account, imageChatModel, signal)) ??
						5 * 60_000 + Math.floor(Math.random() * 10 * 60_000);
					await markAccountFailure(account.id, delay, "gemini");
					errors.push(failure);
					if (toolStarted) throw failure;
					lastError = failure;
					previousKey = resolvedKey;
					if (!isResolver && attempt + 1 < fallback.length)
						await Bun.sleep(800 + Math.floor(Math.random() * 1_600));
					continue;
				}
				if (isAuthFailure(failure)) {
					invalidateUsage(account.id);
					await markAccountFailure(account.id, 5 * 60_000 + Math.floor(Math.random() * 10 * 60_000), "gemini");
					errors.push(failure);
					if (toolStarted) throw failure;
					lastError = failure;
					previousKey = resolvedKey;
					if (!isResolver && attempt + 1 < fallback.length)
						await Bun.sleep(800 + Math.floor(Math.random() * 1_600));
					continue;
				}
				throw failure;
			} finally {
				try {
					if (session) {
						invalidateUsage(account.id);
						try {
							const cleanup = await runAgy(["conversations", "clean", "-y", session], {
								home: account.home,
								timeout: 10_000,
							});
							if (cleanup.code !== 0) {
								logger.warn("Could not remove an agy image conversation", {
									conversationId: session,
									code: cleanup.code,
								});
							}
						} finally {
							await fs.rm(path.join(account.home, ".gemini", "antigravity-cli", "brain", session), {
								recursive: true,
								force: true,
							});
						}
					}
				} catch (error) {
					logger.warn("Could not clean up an agy image session", {
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
		}
		const last = errors.at(-1);
		if (last && (isRateLimited(last) || isAuthFailure(last))) {
			throw new ProviderHttpError(last.message, isRateLimited(last) ? 429 : 401, {
				code: isRateLimited(last) ? "rate_limit" : "authentication",
			});
		}
		if (!last)
			throw new ProviderHttpError("Antigravity image generation is unavailable.", 429, { code: "rate_limit" });
		throw last;
	} finally {
		if (directory) await fs.rm(directory, { recursive: true, force: true });
	}
};
