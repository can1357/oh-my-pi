/**
 * Runtime model-manager factories for catalog providers. Everything else a
 * provider entry carries — default model, env keys, discovery wiring, seed
 * rows — is authored in `src/compat/rules/providers/<id>.kdl` and read from
 * the compiled entry (`src/compat/providers.ts`); this table holds only the
 * code half. Providers without a factory (`azure`,
 * `gitlab-duo`, MiniMax, and the bespoke OAuth-driven manager
 * `openai-codex` built by the
 * coding-agent runtime) still have a KDL entry but no runtime discovery here.
 */
import { providerEntries } from "../compat/providers";
import type { Api } from "../types";
import type { ModelManagerOptions } from "../model-manager";
import { amazonBedrockModelManagerOptions } from "./amazon-bedrock";
import type { ModelManagerConfig, ProviderDescriptor } from "./descriptor-types";
import { googleModelManagerOptions, googleVertexModelManagerOptions } from "./google";
import { ollamaCloudModelManagerOptions } from "./ollama";
import {
	abliterationModelManagerOptions,
	aiandModelManagerOptions,
	aimlApiModelManagerOptions,
	alibabaCodingPlanModelManagerOptions,
	alibabaTokenPlanModelManagerOptions,
	anthropicModelManagerOptions,
	basetenModelManagerOptions,
	bedrockMantleModelManagerOptions,
	arkaneCloudModelManagerOptions,
	bifrostModelManagerOptions,
	cerebrasModelManagerOptions,
	charmHyperModelManagerOptions,
	chutesModelManagerOptions,
	clinePassModelManagerOptions,
	cloudflareAiGatewayModelManagerOptions,
	commandCodeModelManagerOptions,
	coralbricksModelManagerOptions,
	coreWeaveModelManagerOptions,
	deepinfraModelManagerOptions,
	deepseekModelManagerOptions,
	firepassModelManagerOptions,
	fireworksModelManagerOptions,
	githubCopilotModelManagerOptions,
	gmiCloudModelManagerOptions,
	groqModelManagerOptions,
	helmcodeModelManagerOptions,
	huggingfaceModelManagerOptions,
	inceptionModelManagerOptions,
	kiloModelManagerOptions,
	kimiCodeModelManagerOptions,
	litellmModelManagerOptions,
	lmStudioModelManagerOptions,
	metaModelManagerOptions,
	museCodeModelManagerOptions,
	mistralModelManagerOptions,
	modalModelManagerOptions,
	moonshotModelManagerOptions,
	nanoGptModelManagerOptions,
	novitaModelManagerOptions,
	nvidiaModelManagerOptions,
	ollamaModelManagerOptions,
	openaiModelManagerOptions,
	opencodeGoModelManagerOptions,
	opencodeZenModelManagerOptions,
	openrouterModelManagerOptions,
	otariModelManagerOptions,
	qianfanModelManagerOptions,
	qwenPortalModelManagerOptions,
	refuselessModelManagerOptions,
	sakanaModelManagerOptions,
	sambanovaModelManagerOptions,
	sarvamModelManagerOptions,
	scalewayModelManagerOptions,
	siliconflowCnModelManagerOptions,
	siliconflowModelManagerOptions,
	singularityApiDevModelManagerOptions,
	singularityApiTechModelManagerOptions,
	stepfunModelManagerOptions,
	syntheticModelManagerOptions,
	togetherModelManagerOptions,
	umansModelManagerOptions,
	veniceModelManagerOptions,
	vercelAiGatewayModelManagerOptions,
	verdaModelManagerOptions,
	vllmModelManagerOptions,
	waferServerlessModelManagerOptions,
	xaiModelManagerOptions,
	xaiOAuthModelManagerOptions,
	xiaomiModelManagerOptions,
	yoloAutoModelManagerOptions,
	zaiModelManagerOptions,
	zenmuxModelManagerOptions,
	zhipuCodingPlanModelManagerOptions,
} from "./openai-compat";
import {
	cloudflareWorkersAiModelManagerOptions,
	cursorModelManagerOptions,
	devinModelManagerOptions,
	gitLabDuoWorkflowModelManagerOptions,
	liquidModelManagerOptions,
	localModelManagerOptions,
	naceModelManagerOptions,
	subqModelManagerOptions,
	typesafeModelManagerOptions,
	webModelManagerOptions,
} from "./special";
import { stencilModelManagerOptions } from "./stencil";

type ModelManagerFactory = (config: ModelManagerConfig) => ModelManagerOptions<Api>;

const MODEL_MANAGER_FACTORIES: Readonly<Partial<Record<string, ModelManagerFactory>>> = {
	abliteration: config => abliterationModelManagerOptions(config),
	aiand: config => aiandModelManagerOptions(config),
	aimlapi: config => aimlApiModelManagerOptions(config),
	"alibaba-coding-plan": config => alibabaCodingPlanModelManagerOptions(config),
	"alibaba-token-plan": config => alibabaTokenPlanModelManagerOptions(config),
	"amazon-bedrock": config => amazonBedrockModelManagerOptions(config),
	baseten: config => basetenModelManagerOptions(config),
	"bedrock-mantle": config => bedrockMantleModelManagerOptions(config),
	arkanecloud: config => arkaneCloudModelManagerOptions(config),
	bifrost: config => bifrostModelManagerOptions(config),
	anthropic: config => anthropicModelManagerOptions(config),
	cerebras: config => cerebrasModelManagerOptions(config),
	"charm-hyper": config => charmHyperModelManagerOptions(config),
	"cloudflare-ai-gateway": config => cloudflareAiGatewayModelManagerOptions(config),
	"cloudflare-workers-ai": () => cloudflareWorkersAiModelManagerOptions(),
	commandcode: config => commandCodeModelManagerOptions(config),
	chutes: config => chutesModelManagerOptions(config),
	coralbricks: config => coralbricksModelManagerOptions(config),
	"coralbricks-subscription": config => coralbricksModelManagerOptions(config, "coralbricks-subscription"),
	cursor: config => cursorModelManagerOptions(config),
	deepinfra: config => deepinfraModelManagerOptions(config),
	deepseek: config => deepseekModelManagerOptions(config),
	devin: config => devinModelManagerOptions(config),
	"cline-pass": config => clinePassModelManagerOptions(config),
	firepass: config => firepassModelManagerOptions(config),
	fireworks: config => fireworksModelManagerOptions(config),
	"github-copilot": config => githubCopilotModelManagerOptions(config),
	"gitlab-duo-agent": config => gitLabDuoWorkflowModelManagerOptions(config),
	"gmi-cloud": config => gmiCloudModelManagerOptions(config),
	google: config => googleModelManagerOptions(config),
	"google-vertex": config => googleVertexModelManagerOptions(config),
	groq: config => groqModelManagerOptions(config),
	helmcode: config => helmcodeModelManagerOptions(config),
	huggingface: config => huggingfaceModelManagerOptions(config),
	inception: config => inceptionModelManagerOptions(config),
	kilo: config => kiloModelManagerOptions(config),
	"kimi-code": config => kimiCodeModelManagerOptions(config),
	"kimi-code-global": config => kimiCodeModelManagerOptions(config, "kimi-code-global"),
	liquid: () => liquidModelManagerOptions(),
	litellm: config => litellmModelManagerOptions(config),
	local: () => localModelManagerOptions(),
	"lm-studio": config => lmStudioModelManagerOptions(config),
	mistral: config => mistralModelManagerOptions(config),
	modal: config => modalModelManagerOptions(config),
	"muse-code": config => museCodeModelManagerOptions(config),
	meta: config => metaModelManagerOptions(config),
	moonshot: config => moonshotModelManagerOptions(config),
	nace: () => naceModelManagerOptions(),
	nanogpt: config => nanoGptModelManagerOptions(config),
	nvidia: config => nvidiaModelManagerOptions(config),
	novita: config => novitaModelManagerOptions(config),
	ollama: config => ollamaModelManagerOptions(config),
	"ollama-cloud": config => ollamaCloudModelManagerOptions(config),
	openai: config => openaiModelManagerOptions(config),
	"opencode-go": config => opencodeGoModelManagerOptions(config),
	"opencode-zen": config => opencodeZenModelManagerOptions(config),
	openrouter: config => openrouterModelManagerOptions(config),
	otari: config => otariModelManagerOptions(config),
	qianfan: config => qianfanModelManagerOptions(config),
	"qwen-portal": config => qwenPortalModelManagerOptions(config),
	refuseless: config => refuselessModelManagerOptions(config),
	sakana: config => sakanaModelManagerOptions(config),
	sambanova: config => sambanovaModelManagerOptions(config),
	sarvam: config => sarvamModelManagerOptions(config),
	scaleway: config => scalewayModelManagerOptions(config),
	siliconflow: config => siliconflowModelManagerOptions(config),
	"siliconflow-cn": config => siliconflowCnModelManagerOptions(config),
	"singularityapi-dev": config => singularityApiDevModelManagerOptions(config),
	"singularityapi-tech": config => singularityApiTechModelManagerOptions(config),
	stencil: config => stencilModelManagerOptions(config),
	stepfun: config => stepfunModelManagerOptions(config),
	subq: config => subqModelManagerOptions(config),
	synthetic: config => syntheticModelManagerOptions(config),
	together: config => togetherModelManagerOptions(config),
	typesafe: config => typesafeModelManagerOptions(config),
	umans: config => umansModelManagerOptions(config),
	venice: config => veniceModelManagerOptions(config),
	"vercel-ai-gateway": config => vercelAiGatewayModelManagerOptions(config),
	verda: config => verdaModelManagerOptions(config),
	vllm: config => vllmModelManagerOptions(config),
	"wafer-serverless": config => waferServerlessModelManagerOptions(config),
	web: () => webModelManagerOptions(),
	coreweave: config => coreWeaveModelManagerOptions(config),
	xai: config => xaiModelManagerOptions(config),
	"xai-oauth": config => xaiOAuthModelManagerOptions(config),
	xiaomi: config => xiaomiModelManagerOptions(config),
	"xiaomi-token-plan-ams": config =>
		xiaomiModelManagerOptions({ ...config, providerId: "xiaomi-token-plan-ams", tokenPlanRegion: "ams" }),
	"xiaomi-token-plan-cn": config =>
		xiaomiModelManagerOptions({ ...config, providerId: "xiaomi-token-plan-cn", tokenPlanRegion: "cn" }),
	"xiaomi-token-plan-sgp": config =>
		xiaomiModelManagerOptions({ ...config, providerId: "xiaomi-token-plan-sgp", tokenPlanRegion: "sgp" }),
	"yolo-auto": config => yoloAutoModelManagerOptions(config),
	zai: config => zaiModelManagerOptions(config),
	zenmux: config => zenmuxModelManagerOptions(config),
	"zhipu-coding-plan": config => zhipuCodingPlanModelManagerOptions(config),
};

/** Providers whose keyed manager makes discovery authoritative though their catalog entry does not. */
const KEYED_DISCOVERY_AUTHORITATIVE: Readonly<Record<string, true>> = {
	cursor: true,
	litellm: true,
	"ollama-cloud": true,
	typesafe: true,
};

/** Providers whose manager, given a key and a base URL, never lists models (`ProviderDescriptor.listsEndpointModels`). */
const NO_ENDPOINT_MODEL_LIST: Readonly<Record<string, true>> = {
	"amazon-bedrock": true,
	"cloudflare-workers-ai": true,
	firepass: true,
	"google-vertex": true,
	liquid: true,
	local: true,
	nace: true,
	web: true,
};

/**
 * Runtime model-discovery descriptors: every catalog provider with a
 * model-manager factory, paired with its compiled KDL entry.
 */
export const PROVIDER_DESCRIPTORS: readonly ProviderDescriptor[] = Object.values(providerEntries()).flatMap(entry => {
	const createModelManagerOptions = MODEL_MANAGER_FACTORIES[entry.id];
	if (!createModelManagerOptions) return [];
	const discovery = entry.discovery;
	return [
		{
			providerId: entry.id,
			defaultModel: entry.defaultModel,
			createModelManagerOptions,
			allowUnauthenticated: entry.allowUnauthenticated,
			dynamicModelsAuthoritative: entry.dynamicModelsAuthoritative,
			skipCrossProviderReferenceFills: entry.skipCrossProviderReferenceFills,
			...(KEYED_DISCOVERY_AUTHORITATIVE[entry.id] === true && { keyedDiscoveryAuthoritative: true }),
			...(NO_ENDPOINT_MODEL_LIST[entry.id] === true && { listsEndpointModels: false }),
			catalogDiscovery: discovery ? { ...discovery, envVars: discovery.envVars ?? entry.envVars ?? [] } : undefined,
		},
	];
});

/** Default model IDs for all known providers, from their KDL entries. */
export const DEFAULT_MODEL_PER_PROVIDER: Readonly<Record<string, string>> = Object.fromEntries(
	Object.values(providerEntries()).map(entry => [entry.id, entry.defaultModel] as const),
);
