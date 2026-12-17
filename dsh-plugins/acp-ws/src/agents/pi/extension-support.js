// What code flower's pi extension (codeflower-extension.js) makes of its
// environment, without pi: plain functions, so the bridge's tests run them.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';

// The app's key proxy carries a provider's key: JSON {provider: {url, upstream}},
// where `upstream` is what the proxy's `url` stands for.
export const PROXY_VARIABLE = 'CODEFLOWER_PI_PROXY';
// An endpoint of the user's own: JSON {name, baseUrl, api, models: [{id, name?}]}.
export const ENDPOINT_VARIABLE = 'CODEFLOWER_PI_ENDPOINT';
// The endpoint's key (the key proxy's placeholder, or the key itself).
export const ENDPOINT_KEY_VARIABLE = 'CODEFLOWER_PI_API_KEY';
// A JSON file of the MCP servers pi takes, in ACP's shape (the app's mcp_servers).
export const MCP_FILE_VARIABLE = 'CODEFLOWER_PI_MCP_FILE';

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function parseJson(text) {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * A provider's built-in models, called through the key proxy: each model's
 * base URL with the proxy's address in place of the part it stands for.
 * OpenRouter's Claude models take Anthropic's API at https://openrouter.ai/api
 * and the others OpenAI's at …/api/v1, so the proxy stands for their common
 * part and each keeps the rest. A model elsewhere is left out: it would get
 * the placeholder without the proxy.
 */
export function proxiedModels(models, { url, upstream }) {
  const base = String(upstream).replace(/\/+$/, '');
  const proxy = String(url).replace(/\/+$/, '');
  return models.flatMap((model) => {
    const own = String(model?.baseUrl ?? '').replace(/\/+$/, '');
    if (own !== base && !own.startsWith(`${base}/`)) return [];
    return [{ ...model, baseUrl: proxy + own.slice(base.length) }];
  });
}

/** The provider of an endpoint of the user's own, as pi.registerProvider takes it. */
export function endpointProvider(endpoint) {
  if (!object(endpoint) || typeof endpoint.baseUrl !== 'string' || typeof endpoint.name !== 'string') return undefined;
  const models = (Array.isArray(endpoint.models) ? endpoint.models : [])
    .filter((model) => typeof model?.id === 'string' && model.id)
    .map((model) => ({
      id: model.id,
      name: typeof model.name === 'string' && model.name ? model.name : model.id,
      reasoning: model.reasoning === true,
      input: Array.isArray(model.input) && model.input.includes('image') ? ['text', 'image'] : ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: Number.isInteger(model.contextWindow) ? model.contextWindow : 128000,
      maxTokens: Number.isInteger(model.maxTokens) ? model.maxTokens : 16384
    }));
  return {
    name: endpoint.name,
    config: {
      name: endpoint.label ?? endpoint.name,
      baseUrl: endpoint.baseUrl,
      api: endpoint.api === 'anthropic-messages' ? 'anthropic-messages' : 'openai-completions',
      apiKey: `$${ENDPOINT_KEY_VARIABLE}`,
      models
    }
  };
}

const pairs = (list) =>
  Object.fromEntries((Array.isArray(list) ? list : []).filter((pair) => typeof pair?.name === 'string').map((pair) => [pair.name, String(pair.value ?? '')]));

/**
 * An MCP server in ACP's shape ({name, command, args, env: [{name, value}]},
 * or {type: 'http', name, url, headers: [{name, value}]}) as pi takes it
 * (pi.registerMcpServer); undefined for one it does not (SSE).
 */
export function mcpConfig(server) {
  if (!object(server) || typeof server.name !== 'string') return undefined;
  if (server.type === 'http' && typeof server.url === 'string') {
    const headers = pairs(server.headers);
    return { url: server.url, ...(Object.keys(headers).length ? { headers } : {}) };
  }
  if (server.type === undefined && typeof server.command === 'string') {
    const env = pairs(server.env);
    return { command: server.command, args: Array.isArray(server.args) ? server.args.map(String) : [], ...(Object.keys(env).length ? { env } : {}) };
  }
  return undefined;
}

/** pi's names: letters, digits, _ and -, as the app's config already requires. */
export function mcpName(name) {
  return String(name).replace(/[^A-Za-z0-9_-]/g, '_');
}

/**
 * The file of pi's `@earendil-works/pi-ai/compat` beside the pi that runs
 * (`cli`, CODEFLOWER_PI_CLI): pi's packages are in the agent store, where Node
 * does not look from this extension's folder in the image. Undefined when
 * not found.
 */
export function piAiCompat(cli) {
  if (!cli) return undefined;
  let folder;
  try {
    folder = dirname(realpathSync(cli));
  } catch {
    return undefined;
  }
  for (; folder !== dirname(folder); folder = dirname(folder)) {
    const manifest = join(folder, 'node_modules', '@earendil-works', 'pi-ai', 'package.json');
    if (!existsSync(manifest)) continue;
    const entry = parseJson(readFileSync(manifest, 'utf8'))?.exports?.['./compat']?.import;
    return typeof entry === 'string' ? join(dirname(manifest), entry) : undefined;
  }
  return undefined;
}
