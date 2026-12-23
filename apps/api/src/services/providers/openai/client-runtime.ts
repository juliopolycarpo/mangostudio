import type OpenAI from 'openai';

export interface OpenAIClientRuntime<Config> {
  readonly config: Config;
  readonly client: OpenAI;
}

export function createOpenAIClientRuntimeLoader<Config>(
  resolveConfig: (userId: string, modelName?: string) => Promise<Config>,
  createClient: (config: Config) => OpenAI
): (userId: string, modelName?: string) => Promise<OpenAIClientRuntime<Config>> {
  return async (userId, modelName) => {
    const config = await resolveConfig(userId, modelName);
    return {
      config,
      client: createClient(config),
    };
  };
}
