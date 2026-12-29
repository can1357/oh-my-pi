/** Points an error about a media job that is still running at the tool call that fetches its result. */
import { MediaJobUnsettledError } from "@oh-my-pi/pi-ai/error";
import { knownMediaKinds } from "../stencil/media-roster";

/** Name of the media generation tool. */
export const MEDIA_TOOL_NAME = "generate_media";

/**
 * `error` naming the `generate_media` call that fetches its job, when the tool offers its hosted-model
 * operations; the error unchanged otherwise.
 */
export function withJobFollowUp(error: MediaJobUnsettledError): MediaJobUnsettledError {
	if (!error.jobId || !knownMediaKinds()?.length) return error;
	return new MediaJobUnsettledError(
		`${error.message} Fetch its result with ${MEDIA_TOOL_NAME} op=job id=${error.jobId}.`,
		error.status,
		error.jobId,
		{ headers: error.headers, code: error.code, cause: error },
	);
}
