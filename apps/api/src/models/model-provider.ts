import { ServiceUnavailableException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { GenerateContentParameters } from '@google/genai';
import type { Api, Context, Model, SimpleStreamOptions } from '@earendil-works/pi-ai';
import { streamSimple as googleStreamSimple } from '@earendil-works/pi-ai/api/google-generative-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { ModelProvider } from '@bio/contracts';
import { join } from 'node:path';
import { getModelPrice } from '../chat/model-pricing.js';
import type { GeminiContextCache } from './gemini-context-cache.js';

// Provider-specific protocol details stay outside the Agent/session lifecycle.
const providers = {
  deepseek: { prefix: 'DEEPSEEK', baseUrl: 'https://api.deepseek.com', model: 'deepseek-v4-flash', contextWindow: 131072, thinkingFormat: 'deepseek' },
  qwen: { prefix: 'QWEN', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen3.8-flash', contextWindow: 1000000, thinkingFormat: 'qwen' },
  gemini: { prefix: 'GEMINI', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-helium', contextWindow: 1048576, thinkingFormat: undefined },
  'openai-compatible': { prefix: 'LLM', baseUrl: '', model: '', contextWindow: 131072, thinkingFormat: undefined },
} as const;

const isGemini4OrHelium = (modelId: string) => /^gemini-(?:4-|helium(?:$|-))/.test(modelId.toLowerCase());

export function supportsExplicitGeminiContextCache(modelId: string): boolean {
  // Gemini 4 / Helium models rely on automatic implicit caching and do not expose createCachedContent.
  return !isGemini4OrHelium(modelId);
}

// Pi's built-in Google adapter only emits thinkingLevel for Gemini 3 / Gemma 4 and falls back to thinkingBudget otherwise.
function gemini4ThinkingStream(model: Model<Api>, context: Context, options?: SimpleStreamOptions) {
  return googleStreamSimple(model as Model<'google-generative-ai'>, context, {
    ...options,
    onPayload: async (payload, providerModel) => {
      const base = payload as GenerateContentParameters;
      const level = options?.reasoning ? options.reasoning.toUpperCase() : 'MINIMAL';
      const normalized: GenerateContentParameters = {
        ...base,
        config: {
          ...base.config,
          thinkingConfig: options?.reasoning
            ? { includeThoughts: true, thinkingLevel: level as never }
            : { thinkingLevel: level as never },
        },
      };
      return (await options?.onPayload?.(normalized, providerModel)) ?? normalized;
    },
  });
}

export async function createModelRuntime(config: ConfigService, cwd: string, requested?: ModelProvider, geminiStream?: ReturnType<GeminiContextCache['stream']>) {
  const selected = requested ?? config.get<string>('MODEL_PROVIDER', 'gemini');
  if (!Object.hasOwn(providers, selected)) throw new ServiceUnavailableException('Unknown MODEL_PROVIDER');
  const profile = providers[selected as ModelProvider];
  const apiKey = config.get<string>(`${profile.prefix}_API_KEY`)?.trim();
  if (!apiKey) throw new ServiceUnavailableException(`${profile.prefix}_API_KEY is not configured`);
  const baseUrl = config.get<string>(`${profile.prefix}_BASE_URL`, profile.baseUrl).trim();
  const modelId = config.get<string>(`${profile.prefix}_MODEL`, profile.model).trim();
  if (!baseUrl || !modelId) throw new ServiceUnavailableException(`${profile.prefix}_BASE_URL and ${profile.prefix}_MODEL are required`);
  const providerId = `bio-${selected}`;
  const price = getModelPrice(modelId);
  const customStream = selected === 'gemini'
    ? (isGemini4OrHelium(modelId) ? gemini4ThinkingStream : geminiStream)
    : undefined;
  // Isolate credentials and model discovery from the developer's global config.
  const modelRuntime = await ModelRuntime.create({ authPath: join(cwd, 'auth.json'), modelsPath: null, allowModelNetwork: false });
  modelRuntime.registerProvider(providerId, {
    api: selected === 'gemini' ? 'google-generative-ai' : 'openai-completions', baseUrl,
    ...(customStream ? { streamSimple: customStream } : {}),
    models: [{
      id: modelId, name: modelId, reasoning: selected === 'gemini' || !!profile.thinkingFormat, input: config.get<string>(`${profile.prefix}_SUPPORTS_IMAGES`, selected === 'gemini' ? 'true' : 'false') === 'true' ? ['text', 'image'] : ['text'],
      contextWindow: profile.contextWindow, maxTokens: 8192,
      cost: { input: price?.cacheMissInput ?? 0, output: price?.output ?? 0, cacheRead: price?.cacheHitInput ?? 0, cacheWrite: 0 },
      ...(selected === 'gemini' ? {} : { compat: { supportsDeveloperRole: false, supportsReasoningEffort: false, maxTokensField: 'max_tokens' as const, thinkingFormat: profile.thinkingFormat } }),
    }],
  });
  await modelRuntime.setRuntimeApiKey(providerId, apiKey);
  const model = modelRuntime.getModel(providerId, modelId);
  if (!model) throw new ServiceUnavailableException('Agent model is unavailable');
  // Gemini 3.8 Flash and Gemini 4 Hydrogen reject MINIMAL, which Pi emits for thinkingLevel: 'off'.
  const thinkingLevel: 'low' | 'off' = selected === 'gemini' && (modelId === 'gemini-3.8-flash' || modelId === 'gemini-4-hydrogen') ? 'low' : 'off';
  return { modelRuntime, model, thinkingLevel };
}
