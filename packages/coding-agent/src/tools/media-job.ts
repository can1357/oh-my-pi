/** Points an error about a media job that is still running at the operation that fetches its result. */
import { MediaJobUnsettledError } from "@oh-my-pi/pi-ai/error";
import { jobFollowUp } from "../stencil/media-client";
import { knownMediaKinds } from "../stencil/media-roster";

/**
 * `error` naming the operation that fetches its job, when media generation offers its hosted-model
 * operations; the error unchanged otherwise.
 */
export function withJobFollowUp(error: MediaJobUnsettledError): MediaJobUnsettledError {
	if (!error.jobId || !knownMediaKinds()?.length) return error;
	return new MediaJobUnsettledError(`${error.message} ${jobFollowUp(error.jobId)}`, error.status, error.jobId, {
		headers: error.headers,
		code: error.code,
		cause: error,
	});
}
