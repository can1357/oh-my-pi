import { ptree } from "@oh-my-pi/pi-utils";
import { parseInternalUrl } from "../internal-urls/parse";
import { resolveSshPath } from "../internal-urls/ssh-protocol";
import { buildRemoteCommand } from "../ssh/connection-manager";
import { ensurePosixRemote } from "../ssh/file-transfer";
import { wrapInPosixShell } from "../ssh/utils";
import type { ToolSession } from "../tools";
import {
	resolveOutputMaxColumns,
	resolveOutputSinkArtifactMaxBytes,
	resolveOutputSinkWindows,
} from "../tools/output-meta";
import { OutputSink } from "../tools/streaming-output";
import { quotePosixArgument } from "../utils/shell-quote";
import { TerminalGraphicsDecoder } from "../utils/terminal-graphics";
import type { BashResult } from "./bash-executor";

export async function executeRemoteBash(
	session: ToolSession,
	cwd: string,
	command: string,
	options: {
		signal?: AbortSignal;
		timeoutMs?: number;
		sanitizeOutput?: (text: string) => string;
		onPreview?: (text: string) => void;
		onRawChunk?: (text: string) => void;
	},
): Promise<BashResult> {
	const { signal, timeoutMs, onPreview, onRawChunk, sanitizeOutput } = options;
	const deadline = timeoutMs === undefined ? undefined : AbortSignal.timeout(Math.ceil(timeoutMs));
	const lifetime = ptree.combineSignals(signal, deadline);
	const { settings } = session;
	const sink = new OutputSink({
		...resolveOutputSinkWindows(settings),
		artifactMaxBytes: resolveOutputSinkArtifactMaxBytes(settings),
		maxColumns: resolveOutputMaxColumns(settings),
		allocateArtifact: session.allocateOutputArtifact,
		sanitizeOutput,
		onChunk: onPreview ? () => onPreview(sink.preview()) : undefined,
		chunkThrottleMs: 50,
	});
	try {
		lifetime?.throwIfAborted();
		const { target, remotePath } = await resolveSshPath(parseInternalUrl(cwd), {
			cwd: session.cwd,
			settings,
			signal: lifetime,
		});
		const shell = await ensurePosixRemote(target);
		const script = `exec 2>&1\nCDPATH= cd -P ${quotePosixArgument(remotePath)} || exit\n${command}`;
		const argv = await buildRemoteCommand(target, wrapInPosixShell(shell, script));
		lifetime?.throwIfAborted();
		using child = ptree.spawn(["ssh", ...argv], { signal: lifetime });
		const decoder = new TextDecoder();
		const graphics = new TerminalGraphicsDecoder();
		const output = new WritableStream<Uint8Array>({
			write(chunk) {
				const text = graphics.push(decoder.decode(chunk, { stream: true }));
				if (!text) return;
				onRawChunk?.(text);
				sink.push(text);
			},
		});
		try {
			await child.stdout.pipeTo(output, { signal: lifetime });
		} catch (error) {
			if (!lifetime?.aborted) throw error;
		}
		const tail = graphics.push(decoder.decode()) + graphics.finish();
		if (tail) sink.push(tail);
		const result = await child.wait({ allowNonZero: true, allowAbort: true });
		if (result.stderr) sink.push(result.stderr);
		const cancelled = result.exitError?.aborted === true;
		return {
			...(await sink.dump()),
			exitCode: cancelled ? undefined : (result.exitCode ?? undefined),
			cancelled,
			timedOut: cancelled && !signal?.aborted && deadline?.aborted === true,
		};
	} catch (error) {
		if (!lifetime?.aborted) throw error;
		return { ...(await sink.dump()), exitCode: undefined, cancelled: true, timedOut: !signal?.aborted };
	} finally {
		await sink.dispose();
	}
}
