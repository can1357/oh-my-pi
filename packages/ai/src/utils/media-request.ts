/** Request plumbing shared by the image, speech and video transports. */
import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import { STENCIL_PROVIDER } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { isRecord } from "@oh-my-pi/pi-utils";
import { MediaJobUnsettledError, type ProviderHttpError } from "../error/classes";
import { attach, create, Flag } from "../error/flags";
import { isUsageLimitStatus, markModelScopedLimit } from "../error/rate-limit";
import { applyInferenceHeaders } from "../providers/inference-headers";

/** The model's configured headers, with the ones resolved at request time on top. */
export async function modelHeaders(model: Model<Api>, signal?: AbortSignal): Promise<Record<string, string>> {
	return { ...model.headers, ...(await model.resolveHeaders?.(signal)) };
}

/** {@link modelHeaders} plus, for Stencil Cloud, the client and session attribution its chat requests carry. */
export async function mediaRequestHeaders(
	model: Model<Api>,
	sessionId: string | undefined,
	signal: AbortSignal | undefined,
): Promise<Record<string, string>> {
	const headers = await modelHeaders(model, signal);
	if (model.provider === STENCIL_PROVIDER) {
		applyInferenceHeaders(headers, {
			provider: model.provider,
			protocol: "openai",
			sessionId,
			compat: model.compat,
		});
	}
	return headers;
}

/** `window` of a `plan_limit` refusal that spent the media budget; any other window is shared with chat. */
const MEDIA_BUDGET_WINDOW = "30d";

/**
 * The error to raise for a failed media request: `error`, except for these Stencil Cloud answers.
 * - A job that outlived the request (`job_running`) or whose billing is unknown (`billing_outcome_unknown`)
 *   becomes a {@link MediaJobUnsettledError}.
 * - `plan_limit` is a usage limit of the account whatever its message says, so another login takes over;
 *   the error names the reset time.
 * - A quota or billing refusal is scoped to its model, unless a window chat shares ran out. The omp pass
 *   meters media apart from chat, so a spent media budget must not block the login's chat models.
 */
export function mediaRequestError(model: Model<Api>, error: ProviderHttpError, bodyText: string): ProviderHttpError {
	if (model.provider !== STENCIL_PROVIDER) return error;
	let body: unknown;
	try {
		body = JSON.parse(bodyText);
	} catch {}
	const detail = isRecord(body) && isRecord(body.error) ? body.error : undefined;
	const code = detail?.type;
	if (isUsageLimitStatus(error.status)) {
		if (code !== "plan_limit") return markModelScopedLimit(error);
		const mediaBudget = detail?.window === MEDIA_BUDGET_WINDOW;
		const resetsAt = typeof detail?.resetsAt === "string" ? Date.parse(detail.resetsAt) : Number.NaN;
		if (!Number.isNaN(resetsAt)) {
			// Credential rotation reads the block's length from this wording.
			error.message += ` The omp pass ${mediaBudget ? "media budget" : "limit"} will reset at ${new Date(resetsAt).toISOString()}.`;
		}
		attach(error, create(Flag.UsageLimit));
		return mediaBudget ? markModelScopedLimit(error) : error;
	}
	if (code !== "job_running" && code !== "billing_outcome_unknown") return error;
	const jobId = typeof detail?.jobId === "string" && detail.jobId ? detail.jobId : undefined;
	const state =
		code === "job_running"
			? `is still running${jobId ? ` as job ${jobId}` : ""} and will be billed`
			: `may still run and be billed${jobId ? ` as job ${jobId}` : ""}`;
	return new MediaJobUnsettledError(
		`${model.provider}/${model.id} ${state}. Do not send this request again.`,
		error.status,
		jobId,
		{ headers: error.headers, code },
	);
}
