import { AnthropicInbandScanner, invokeDialectRenderers } from "./anthropic";
import { DeepSeekInbandScanner } from "./deepseek";
import { renderToolResponseResults } from "./rendering";
import type { DialectDefinition, InbandScanEvent, InbandScanner, InbandScannerOptions } from "./types";
import dialectPrompt from "./xml.md" with { type: "text" };

export class XmlInbandScanner implements InbandScanner {
	readonly #inner: InbandScanner;

	constructor(options: InbandScannerOptions = {}) {
		this.#inner =
			options.xmlTagset === "dsml" ? new DeepSeekInbandScanner(options) : new AnthropicInbandScanner(options);
	}

	feed(text: string): InbandScanEvent[] {
		return this.#inner.feed(text);
	}

	flush(): InbandScanEvent[] {
		return this.#inner.flush();
	}
}

const definition: DialectDefinition = {
	dialect: "xml",
	prompt: dialectPrompt,
	createScanner: options => new XmlInbandScanner(options),
	...invokeDialectRenderers(undefined, renderToolResponseResults),
};

export default definition;
