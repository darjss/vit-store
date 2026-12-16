import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { Env } from "./env";

export const adminModel = "gpt-6.1-terra";
export const modelName = (env: Env) => env.MODEL ?? "claude-haiku-5-5";

export const createModel = (env: Env, model = modelName(env)) => {
	if (model.startsWith("claude-")) {
		if (!env.ANTHROPIC_API_KEY) {
			throw new Error("Missing ANTHROPIC_API_KEY for Messenger");
		}
		return createAnthropic({ apiKey: env.ANTHROPIC_API_KEY })(model);
	}
	// With the LLM VPC binding, model calls go worker -> VPC -> tunnel ->
	// CLIProxyAPI on the dev box. Without it, plain fetch.
	const llm = env.LLM;
	const fetcher: typeof fetch | undefined =
		llm === undefined ? undefined : (input, init) => llm.fetch(input, init);
	const settings = { apiKey: env.OPENAI_API_KEY, baseURL: env.OPENAI_BASE_URL, fetch: fetcher };
	// Vertex requires the Google provider to round-trip thought signatures between tool calls.
	return model.startsWith("google/")
		? createOpenAICompatible({
				...settings,
				baseURL: settings.baseURL ?? "",
				name: "google",
			}).chatModel(model)
		: createOpenAI(settings).chat(model);
};

export const providerOptions = {
	anthropic: {
		cacheControl: { type: "ephemeral" },
		effort: "medium",
		thinking: { type: "disabled" },
	},
	google: { reasoningEffort: "none" },
	openai: { reasoningEffort: "none" },
} as const;
