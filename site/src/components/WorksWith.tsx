const icons = import.meta.glob<string>("../assets/works-with/*.svg", {
	eager: true,
	import: "default",
	query: "?url",
});

/** Ordered marquee roster; filenames match `src/assets/works-with/`.
 *  Anthropic sits ~6th so it lands in the center color window at rest. */
const providers: ReadonlyArray<[file: string, name: string]> = [
	["meta", "Meta"],
	["deepseek", "DeepSeek"],
	["qwen-portal", "Qwen"],
	["google", "Google"],
	["openai", "OpenAI"],
	["anthropic", "Anthropic"],
	["xai", "xAI"],
	["moonshot", "Moonshot"],
	["zai", "Z.ai"],
	["minimax", "MiniMax"],
	["stepfun", "StepFun"],
	["groq", "Groq"],
	["cerebras", "Cerebras"],
	["fireworks", "Fireworks"],
	["together", "Together"],
	["openrouter", "OpenRouter"],
	["github-copilot", "GitHub Copilot"],
	["huggingface", "Hugging Face"],
	["amazon-bedrock", "Amazon Bedrock"],
	["azure", "Azure"],
	["cohere", "Cohere"],
	["nvidia", "NVIDIA"],
	["ollama", "Ollama"],
	["llama.cpp", "llama.cpp"],
	["vllm", "vLLM"],
	["mistral", "Mistral"],
];

function Row({ hidden = false, gray = false }: { hidden?: boolean; gray?: boolean }) {
	return (
		<div aria-hidden={hidden || undefined} className="flex items-center">
			{providers.map(([file, name]) => (
				<img
					key={file}
					src={icons[`../assets/works-with/${file}.svg`]}
					alt={hidden ? "" : name}
					title={name}
					width={24}
					height={24}
					decoding="async"
					className={`mr-10 h-6 w-6 shrink-0 ${gray ? "grayscale brightness-125 opacity-50" : ""}`}
				/>
			))}
		</div>
	);
}

/**
 * "Compatible" logo marquee under the install row. Two synchronized tracks:
 * a grayscale base and a full-color copy masked to a center window, so each
 * mark saturates as it crosses the middle and fades back to chassis gray at
 * the edges. Hover pauses; prefers-reduced-motion holds the track still with
 * the color window centered on the resting roster.
 */
export function WorksWith({ className = "" }: { className?: string }) {
	return (
		<div className={className}>
			<p className="mb-3 text-[10px] uppercase tracking-[0.24em] mono-fig text-[var(--fg-faint)]">compatible</p>
			<div className="marquee relative overflow-hidden">
				<div className="marquee-track flex w-max items-center">
					<Row gray />
					<Row gray hidden />
				</div>
				<div aria-hidden className="marquee-color pointer-events-none absolute inset-0">
					<div className="marquee-track flex w-max items-center">
						<Row hidden />
						<Row hidden />
					</div>
				</div>
			</div>
		</div>
	);
}
