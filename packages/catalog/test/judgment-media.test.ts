import { describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveJudgmentMediaPolicy } from "@oh-my-pi/pi-catalog/compat/judgment-media";
import { resolveJudgmentQuestionsMax } from "@oh-my-pi/pi-catalog/compat/judgment-questions";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { openrouterModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { spec } from "./helpers/ucatalog2";

describe("multimodal judgment catalog policies", () => {
	test("bundles direct Google Gemini Decision 2 with full multimodal inputs and upload policy", () => {
		const model = getBundledModel("google", "gemini-decision-2");
		expect(model).toBeDefined();
		expect(model.api).toBe("google-decisions");
		expect(model.kind).toBe("judge");
		expect(model.input).toEqual(["text", "image", "audio", "video", "document"]);
		expect(model.cost.input).toBe(0.1);
		expect(model.cost.output).toBe(0);
		expect(model.contextWindow).toBe(262_144);
		expect(resolveJudgmentQuestionsMax(model)).toBe(1000);
		expect(resolveJudgmentMediaPolicy(model)).toMatchObject({
			questionTypes: ["noul", "choice", "score"],
			allowsMediaOnly: true,
			upload: "google-files",
		});
	});

	test("restricts Stencil and OpenRouter Gemini Decision models away from box questions and Google Files uploads", () => {
		const stencil = buildModel(
			spec("stencil-systemone", "stencil", "gemini-decision-2", { input: ["text", "image"] }),
		);
		expect(resolveJudgmentMediaPolicy(stencil)).toMatchObject({
			questionTypes: ["noul", "choice", "score"],
			upload: "none",
		});
		expect(resolveJudgmentQuestionsMax(stencil)).toBe(1000);

		const openrouterLatest = buildModel(
			spec("openrouter-decisions", "openrouter", "~google/gemini-decision-latest", {
				input: ["text", "image", "audio", "video", "document"],
			}),
		);
		expect(resolveJudgmentMediaPolicy(openrouterLatest)).toMatchObject({
			questionTypes: ["noul", "choice", "score"],
			allowsMediaOnly: true,
			upload: "none",
		});
		expect(resolveJudgmentQuestionsMax(openrouterLatest)).toBe(1000);
	});

	test("restricts Jev 1.13 away from box questions while leaving Jev 1.14 unassigned for wire boxes", () => {
		const jev113 = buildModel(spec("typesafe", "typesafe", "jev-1.13.0", { input: ["text", "image"] }));
		const jev114 = buildModel(spec("typesafe", "typesafe", "jev-1.14.0", { input: ["text", "image"] }));
		expect(resolveJudgmentMediaPolicy(jev113).questionTypes).toEqual(["noul", "choice", "score"]);
		expect(resolveJudgmentMediaPolicy(jev114).questionTypes).toBeUndefined();
	});

	test("bundles Cloudflare Clef Omni audio/video limits separately from Clef", () => {
		const omni = getBundledModel("cloudflare-workers-ai", "@cf/cloudflare/clef-omni");
		const clef = getBundledModel("cloudflare-workers-ai", "@cf/cloudflare/clef");
		expect(omni.input).toEqual(["text", "image", "audio", "video"]);
		expect(clef.input).toEqual(["text", "image"]);

		const omniPolicy = resolveJudgmentMediaPolicy(omni);
		expect(omniPolicy.audio?.maxCount).toBe(4);
		expect(omniPolicy.audio?.maxBytes).toBe(8 * 1024 * 1024);
		expect(omniPolicy.audio?.maxDurationSeconds).toBe(300);
		expect(omniPolicy.video?.maxCount).toBe(2);
		expect(omniPolicy.video?.maxBytes).toBe(16 * 1024 * 1024);
		expect(omniPolicy.video?.maxDurationSeconds).toBe(60);
		expect(omniPolicy.limits?.maxAudioVideoBytes).toBe(16 * 1024 * 1024);

		const clefPolicy = resolveJudgmentMediaPolicy(clef);
		expect(clefPolicy.audio).toBeUndefined();
		expect(clefPolicy.video).toBeUndefined();
	});

	test("OpenRouter Decisions discovery maps file, audio, video, and image modalities", async () => {
		const fetchStub: FetchImpl = async input => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("output_modalities=decisions")) {
				return new Response(
					JSON.stringify({
						data: [
							{
								id: "google/gemini-decision-2",
								name: "Google: Gemini Decision 2",
								context_length: 262_144,
								architecture: {
									input_modalities: ["text", "image", "audio", "video", "file"],
									output_modalities: ["decisions"],
								},
								pricing: { prompt: "0.0000001", completion: "0" },
							},
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response(JSON.stringify({ data: [] }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		};
		const opts = openrouterModelManagerOptions({ fetch: fetchStub });
		const discovered = await opts.fetchDynamicModels!();
		const g2 = discovered?.find(row => row.id === "google/gemini-decision-2");
		expect(g2).toBeDefined();
		expect(g2?.input).toEqual(["text", "image", "audio", "video", "document"]);
	});

	test("bundles OpenRouter Gemini Decision 2 and Clef Omni with full modalities and restricts unverified models away from box", () => {
		const orG2 = getBundledModel("openrouter", "google/gemini-decision-2");
		const orOmni = getBundledModel("openrouter", "cloudflare/clef-omni");
		const orJev114 = getBundledModel("openrouter", "typesafe/jev-1.14");
		const orUnknown = buildModel(
			spec("openrouter-decisions", "openrouter", "vendor/custom-decision", { input: ["text", "image"] }),
		);

		expect(orG2.input).toEqual(["text", "image", "audio", "video", "document"]);
		expect(orOmni.input).toEqual(["text", "image", "audio", "video"]);
		expect(resolveJudgmentMediaPolicy(orJev114).questionTypes).toEqual(["noul", "choice", "score", "box"]);
		expect(resolveJudgmentMediaPolicy(orUnknown).questionTypes).toEqual(["noul", "choice", "score"]);
	});
});
