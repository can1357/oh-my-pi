import * as AIError from "../error";
import type { ProviderTransport } from "./build";

/** ChatGPT subscriptions only support the Responses transport. */
export const openAIChatGPTTransport: ProviderTransport = {
	prepareModel: model => {
		if (model.api !== "openai-responses") {
			throw new AIError.ConfigurationError("OpenAI ChatGPT subscription models require the openai-responses API");
		}
		return model;
	},
};
