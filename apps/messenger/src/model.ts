import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { Env } from "./env";

export const modelName = (env: Env): string => env.MODEL ?? "gpt-6.1-terra";

// Every model speaks OpenAI-compatible chat completions: GPT through
// CLIProxyAPI at OPENAI_BASE_URL, Gemini ("google/...") through Vertex AI's
// openapi endpoint. Gemini rejects a tool step whose call lost the
// thought_signature it handed out; the openai-compatible provider named
// "google" round-trips it and @ai-sdk/openai drops it.
export const createModel = (env: Env) => {
	// With the LLM VPC binding, model calls go worker -> VPC -> tunnel ->
	// CLIProxyAPI on the dev box. Without it, plain fetch.
	const llm = env.LLM;
	const fetcher: typeof fetch | undefined =
		llm === undefined ? undefined : (input, init) => llm.fetch(input, init);
	const model = modelName(env);
	const settings = { apiKey: env.OPENAI_API_KEY, baseURL: env.OPENAI_BASE_URL, fetch: fetcher };
	return model.startsWith("google/")
		? createOpenAICompatible({
				...settings,
				baseURL: settings.baseURL ?? "",
				name: "google",
			}).chatModel(model)
		: createOpenAI(settings).chat(model);
};

// Reasoning is off: chat models accept reasoningEffort "none".
export const providerOptions = {
	google: { reasoningEffort: "none" },
	openai: { reasoningEffort: "none" },
} as const;
