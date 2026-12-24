import { emitKeypressEvents, type Key } from "node:readline";
import { Args, CliUsageError, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { secretsHelp } from "../cli/command-help";
import { isUnsafeSecretName } from "../secrets/detect";
import { normalizeSecretId } from "../secrets/id";
import { SecretStoreError, UserSecretStore } from "../secrets/store";

const USAGE =
	"Use `omp secrets [list]`, `omp secrets add <name> [--stdin]`, `omp secrets rm <name>`, or `omp secrets rename <old> <new>`. Secret values are never accepted as arguments.";
const UNENCRYPTED_NOTICE = "storage: agent.db (OS keychain unavailable)";

async function readMaskedSecret(): Promise<string> {
	const input = process.stdin;
	const wasRaw = input.isRaw;
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	let value = "";
	const cancel = () => reject(new CliUsageError("Secret entry cancelled."));
	const onKeypress = (text: string | undefined, key: Key) => {
		if (key.name === "return" || key.name === "enter") {
			resolve(value);
		} else if (key.name === "escape" || (key.ctrl && (key.name === "c" || key.name === "d"))) {
			cancel();
		} else if (key.name === "backspace") {
			value = value.slice(0, /[\uDC00-\uDFFF]$/.test(value) ? -2 : -1);
		} else if (text && !key.ctrl && !key.meta && !/\p{Cc}/u.test(text)) {
			value += text;
		}
	};

	emitKeypressEvents(input);
	input.setRawMode(true);
	try {
		input.on("keypress", onKeypress);
		input.once("end", cancel);
		input.once("error", cancel);
		process.stderr.write("Secret value (input hidden): ");
		input.resume();
		return await promise;
	} finally {
		input.pause();
		input.off("keypress", onKeypress);
		input.off("end", cancel);
		input.off("error", cancel);
		input.setRawMode(wasRaw);
		process.stderr.write("\n");
	}
}

export default class Secrets extends Command {
	static description = secretsHelp.description;

	static args = {
		action: Args.string({ description: "list (default), add/set, rm/delete, or rename" }),
		name: Args.string({ description: "Secret name" }),
		newName: Args.string({ description: "New name (rename only)" }),
	};

	static flags = {
		stdin: Flags.boolean({ description: "Read the exact secret value from piped stdin (add/set only)" }),
	};

	async run(): Promise<void> {
		const { args, flags, argv } = await this.parse(Secrets).catch(() => {
			// Parse errors can quote unexpected flags. A caller may have passed a value by mistake.
			throw new CliUsageError(USAGE);
		});
		const action = args.action ?? "list";
		const adding = action === "add" || action === "set";
		const removing = action === "rm" || action === "delete";
		const renaming = action === "rename";
		const expectedArgs = action === "list" ? (args.action === undefined ? 0 : 1) : renaming ? 3 : 2;
		if (
			(!adding && !removing && !renaming && action !== "list") ||
			argv.length !== expectedArgs ||
			(flags.stdin && !adding)
		) {
			throw new CliUsageError(USAGE);
		}

		const id = args.name === undefined ? undefined : normalizeSecretId(args.name);
		const newId = args.newName === undefined ? undefined : normalizeSecretId(args.newName);
		if ((action !== "list" && !id) || (renaming && !newId)) throw new CliUsageError("Invalid secret name.");

		let value: string | undefined;
		if (adding) {
			if (flags.stdin ? process.stdin.isTTY : !process.stdin.isTTY) {
				throw new CliUsageError("Use a terminal for hidden input or pipe the value with --stdin.");
			}
			value = flags.stdin ? await Bun.stdin.text() : await readMaskedSecret();
			if (value.length === 0) throw new CliUsageError("A secret value cannot be empty.");
			if (isUnsafeSecretName(args.name!, value)) {
				throw new CliUsageError("The name resembles a secret value. Choose a different name.");
			}
		}

		const store = await UserSecretStore.open();
		try {
			if (action === "list") {
				const storage = store.writeError
					? `storage: OS keychain (${store.writeError.message})`
					: store.encrypted
						? "storage: OS keychain"
						: UNENCRYPTED_NOTICE;
				process.stdout.write(`${storage}\n`);
				for (const row of store.listMeta())
					process.stdout.write(`${row.id}\t${new Date(row.updatedAt).toISOString()}\n`);
			} else if (adding) {
				if (store.writeError) throw new CliUsageError(store.writeError.message);
				store.set(id!, value!);
				if (!store.encrypted) process.stderr.write(`Warning: ${UNENCRYPTED_NOTICE}\n`);
				process.stdout.write(`Saved @s:${id}\n`);
			} else if (removing) {
				if (!store.delete(id!)) throw new CliUsageError("Secret not found.");
				process.stdout.write(`Removed @s:${id}\n`);
			} else {
				if (isUnsafeSecretName(args.newName!, store.get(id!) ?? "")) {
					throw new CliUsageError("The new name resembles a secret value. Choose a different name.");
				}
				store.rename(id!, newId!);
				process.stdout.write(`Renamed @s:${id} to @s:${newId}\n`);
			}
		} catch (error) {
			if (error instanceof SecretStoreError) throw new CliUsageError(error.message);
			throw error;
		} finally {
			store.close();
		}
	}
}
