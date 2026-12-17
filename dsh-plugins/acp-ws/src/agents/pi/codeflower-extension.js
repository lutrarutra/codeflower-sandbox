// code flower's extension for pi, which launch.sh loads (-e) into every pi the
// sandbox starts: a chat's, the shell's `pi`, the terminal UI. It reads only
// its environment, never the project's files, so what it sets lasts this run:
// - the app's key proxy for a provider's key (CODEFLOWER_PI_PROXY): that
//   provider's built-in models are called through the proxy;
// - an endpoint of the user's own (CODEFLOWER_PI_ENDPOINT), e.g. vLLM on the
//   cluster, as a provider with its models;
// - the app's MCP servers that pi takes (CODEFLOWER_PI_MCP_FILE), which pi's
//   ACP adapter does not pass on.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  ENDPOINT_VARIABLE,
  MCP_FILE_VARIABLE,
  PROXY_VARIABLE,
  endpointProvider,
  mcpConfig,
  mcpName,
  parseJson,
  piAiCompat,
  proxiedModels
} from './extension-support.js';

const warn = (message) => process.stderr.write(`codeflower: ${message}\n`);

export default async function codeflower(pi) {
  const proxied = parseJson(process.env[PROXY_VARIABLE]);
  if (proxied && typeof proxied === 'object') {
    // The providers' built-in models, from pi's own catalog. Without it pi
    // still starts, and calls the provider without the proxy.
    let getModels;
    try {
      const compat = piAiCompat(process.env.CODEFLOWER_PI_CLI);
      ({ getModels } = await import(compat ? pathToFileURL(compat).href : '@earendil-works/pi-ai/compat'));
    } catch (error) {
      warn(`pi's model catalog: ${error.message}`);
    }
    for (const [provider, route] of Object.entries(getModels ? proxied : {})) {
      try {
        const models = proxiedModels(getModels(provider) ?? [], route);
        if (models.length) pi.registerProvider(provider, { baseUrl: route.url, models });
        else pi.registerProvider(provider, { baseUrl: route.url });
      } catch (error) {
        warn(`${provider} through the key proxy: ${error.message}`);
      }
    }
  }

  const endpoint = endpointProvider(parseJson(process.env[ENDPOINT_VARIABLE]));
  if (endpoint) {
    try {
      pi.registerProvider(endpoint.name, endpoint.config);
    } catch (error) {
      warn(`the endpoint ${endpoint.name}: ${error.message}`);
    }
  }

  const file = process.env[MCP_FILE_VARIABLE];
  const servers = file ? parseJson(readText(file)) : undefined;
  for (const server of Array.isArray(servers) ? servers : []) {
    const config = mcpConfig(server);
    if (!config) continue;
    try {
      pi.registerMcpServer(mcpName(server.name), config);
    } catch (error) {
      warn(`the MCP server ${server.name}: ${error.message}`);
    }
  }
}

function readText(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}
