const LOGOS = import.meta.glob<string>('../assets/works-with/*.svg', {
   eager: true,
   query: '?url',
   import: 'default',
});

/** The original roster, in its order: logo file under `assets/works-with`, then the name. */
const ROSTER: readonly (readonly [string, string])[] = [
   ['meta', 'Meta'],
   ['deepseek', 'DeepSeek'],
   ['qwen-portal', 'Qwen'],
   ['google', 'Google'],
   ['openai', 'OpenAI'],
   ['anthropic', 'Anthropic'],
   ['xai', 'xAI'],
   ['moonshot', 'Moonshot'],
   ['zai', 'Z.ai'],
   ['minimax', 'MiniMax'],
   ['stepfun', 'StepFun'],
   ['groq', 'Groq'],
   ['cerebras', 'Cerebras'],
   ['fireworks', 'Fireworks'],
   ['together', 'Together'],
   ['openrouter', 'OpenRouter'],
   ['github-copilot', 'GitHub Copilot'],
   ['huggingface', 'Hugging Face'],
   ['amazon-bedrock', 'Amazon Bedrock'],
   ['azure', 'Azure'],
   ['cohere', 'Cohere'],
   ['nvidia', 'NVIDIA'],
   ['ollama', 'Ollama'],
   ['llama.cpp', 'llama.cpp'],
   ['vllm', 'vLLM'],
   ['mistral', 'Mistral'],
];

/** The twenty-six providers on the wall: a name and the URL of its logo, used as a single-colour mask. */
export const PROVIDERS = ROSTER.map(([file, name]) => ({
   name,
   logo: LOGOS[`../assets/works-with/${file}.svg`] ?? '',
}));
