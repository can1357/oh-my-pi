import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderConfig } from "@oh-my-pi/pi-coding-agent";
import type { GeneratedImage } from "@oh-my-pi/pi-ai/images";
import { parseImageMetadata } from "@oh-my-pi/pi-utils";
import {
	accountsForRequest,
	clearAccountFailure,
	ensureAccounts,
	isAccountCooling,
	linkedAccountIds,
	markAccountFailure,
	markAccountUsed,
	nextAccountReadyAt,
} from "./accounts";
import { runAgy } from "./cli";
import { cost, imageModel } from "./catalog";
import { isAuthFailure, isRateLimited } from "./errors";
import { stageImage } from "./media";
import { lockAccount, runCli } from "./native";
import { invalidateUsage, rankAccounts, rateLimitDelay } from "./usage";

const imageChatModel = "gemini-4-neon";

async function generatedImage(brain: string): Promise<GeneratedImage> {
	const files = await readdir(brain, { withFileTypes: true });
	for (const file of files) {
		if (!file.isFile() || !/\.(png|jpe?g|webp|gif)$/i.test(file.name)) continue;
		const bytes = await Bun.file(join(brain, file.name)).bytes();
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
	const selected =
		typeof apiKey === "function" ? await apiKey({ error: undefined, lastChance: false, signal }) : undefined;
	const requestedId = typeof selected === "object" ? selected.oauthIdentity?.accountId : undefined;
	const all = await ensureAccounts();
	if (!all.length) throw new Error("Open /login and choose Antigravity (agy) to generate images.");
	const ready = await accountsForRequest(requestedId, linkedAccountIds(), "gemini");
	const scoped = requestedId ? ready.filter(account => account.id === requestedId) : ready;
	if (!scoped.length) {
		const until = nextAccountReadyAt(all, "gemini");
		throw new Error(
			`429 RESOURCE_EXHAUSTED. Antigravity image generation is unavailable${until ? ` until ${new Date(until).toLocaleString("en-US")}` : ""}.`,
		);
	}
	const preferred = requestedId ? scoped.find(account => account.id === requestedId) : undefined;
	const rest = await rankAccounts(
		scoped.filter(account => account.id !== preferred?.id),
		imageChatModel,
		signal,
	);
	const ranked = preferred ? [preferred, ...rest] : rest;
	let directory: string | undefined;
	const errors: Error[] = [];
	try {
		directory = await mkdtemp(join(tmpdir(), "agy-image-"));
		const paths = request.inputImages?.map((image, i) => stageImage(directory!, i, image));
		const args = {
			ImageName: "image",
			Prompt: request.prompt,
			AspectRatio: request.aspectRatio,
			ImagePaths: paths?.length ? paths : undefined,
		};
		const prompt = `Call generate_image once with these arguments: ${JSON.stringify(args)}${request.imageSize ? `\nRequested output size: ${request.imageSize}` : ""}`;
		for (let index = 0; index < ranked.length; index++) {
			const account = ranked[index]!;
			const unlock = await lockAccount(account.id, signal);
			if (isAccountCooling(account.id, "gemini")) {
				unlock();
				continue;
			}
			let session: string | undefined;
			let response = "";
			let succeeded = false;
			let toolStarted = false;
			try {
				const result = await runCli(
					{
						cwd: directory,
						agent: "agy-image",
						model: imageChatModel,
						effort: "low",
						signal,
						onText(delta) {
							response += delta;
						},
						onSession(value) {
							if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value))
								throw new Error("Invalid image conversation ID.");
							session = value;
						},
						onToolStart() {
							toolStarted = true;
						},
						onTool(name, ok) {
							if (name === "generate_image" && ok) succeeded = true;
						},
					},
					account.home,
					prompt,
				);
				if (!session || session !== result.sessionId || !succeeded) {
					throw new Error(`generate_image failed. ${response.trim().slice(0, 400)}`);
				}
				const image = await generatedImage(join(account.home, ".gemini", "antigravity-cli", "brain", session));
				signal?.throwIfAborted();
				clearAccountFailure(account.id, "gemini");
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
					markAccountFailure(account.id, delay, "gemini");
					errors.push(failure);
					if (toolStarted) throw failure;
					if (index + 1 < ranked.length) await Bun.sleep(800 + Math.floor(Math.random() * 1_600));
					signal?.throwIfAborted();
					continue;
				}
				if (isAuthFailure(failure)) {
					invalidateUsage(account.id);
					markAccountFailure(account.id, 5 * 60_000 + Math.floor(Math.random() * 5 * 60_000), "gemini");
					errors.push(failure);
					if (toolStarted) throw failure;
					if (index + 1 < ranked.length) await Bun.sleep(800 + Math.floor(Math.random() * 1_600));
					signal?.throwIfAborted();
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
							if (cleanup.code !== 0)
								process.stderr.write(`Could not remove agy image conversation ${session}.\n`);
						} finally {
							await rm(join(account.home, ".gemini", "antigravity-cli", "brain", session), {
								recursive: true,
								force: true,
							});
						}
					}
				} catch (error) {
					process.stderr.write(
						`Could not clean up agy image session: ${error instanceof Error ? error.message : String(error)}\n`,
					);
				} finally {
					unlock();
				}
			}
		}
		throw errors.at(-1) ?? new Error("Antigravity image generation failed.");
	} finally {
		if (directory) await rm(directory, { recursive: true, force: true });
	}
};
