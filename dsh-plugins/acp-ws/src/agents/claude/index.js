// Claude Code through its ACP adapter.
import { dirname, join } from 'node:path';
import { exists, InvalidRequest, isKeyPlaceholder, newestFile, readJson, readText, writePrivate } from '../support.js';
import { transcriptPath } from './mirror.js';
import { claudePlugins } from './plugins.js';

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const USAGE_TIMEOUT_MS = 15_000;
// What `claude setup-token`'s subscription tokens start with.
const OAUTH_TOKEN_PREFIX = 'sk-ant-oat';
// How an async task's end reads as a turn's stop reason.
const TURN_END = { completed: 'end_turn', stopped: 'cancelled', failed: 'error' };
// The longest a Bash command may run: 7 days, for long pipelines run in the
// background. Under the SDK, Claude Code stops a background command after 30
// minutes unless its `timeout` says longer, and that `timeout` is capped at
// BASH_MAX_TIMEOUT_MS (10 minutes by default; above 2 hours it raises the
// background cap too). Without this, the agent starts long jobs with nohup,
// where neither it nor the chat hears when they end.
const BASH_MAX_TIMEOUT_MS = String(7 * 24 * 60 * 60_000);

export default function claude({ descriptor, home, modules, environment }) {
  // The user's own BASH_MAX_TIMEOUT_MS (the worker's environment) wins.
  const env = { ...(environment?.BASH_MAX_TIMEOUT_MS ? {} : { BASH_MAX_TIMEOUT_MS }), ...descriptor.env };
  return {
    env,
    // The app's key proxy (CODEFLOWER_KEY_PROXY) holds the key, and the one
    // stored is its placeholder: Claude Code calls the API through it. Only
    // in the environment, so a later run without it calls the API itself.
    useKeyProxy(url) {
      env.ANTHROPIC_BASE_URL = url;
    },
    // The same for `claude` typed in the sandbox's shell terminal.
    async shellEnvironment() {
      return env.ANTHROPIC_BASE_URL ? { ANTHROPIC_BASE_URL: env.ANTHROPIC_BASE_URL } : {};
    },
    // With no key in the app's config, a placeholder stored by an earlier run
    // goes (isKeyPlaceholder), so that Claude Code asks to sign in.
    async forgetPlaceholder() {
      if (!home) return false;
      const file = join(home, 'settings.json');
      const settings = await readJson(file);
      if (!isKeyPlaceholder(settings?.env?.ANTHROPIC_API_KEY)) return false;
      const { ANTHROPIC_API_KEY: _placeholder, ...rest } = settings.env;
      await writePrivate(file, `${JSON.stringify({ ...settings, env: rest }, null, 2)}\n`);
      return true;
    },
    // Claude Code is not in the image, whose license does not allow passing it
    // on: the app downloads it and binds the SDK into `modules` and the CLI at
    // CLAUDE_CODE_EXECUTABLE. Says what is missing, if anything.
    async missing() {
      if (!modules) return undefined;
      const sdk = join(modules, '@anthropic-ai/claude-agent-sdk/package.json');
      const executable = descriptor.env.CLAUDE_CODE_EXECUTABLE;
      if ((await exists(sdk)) && (await exists(executable))) return undefined;
      return 'Claude Code is not installed in this sandbox. The code flower app downloads it and binds it in ' +
        'when it starts a Claude Code worker: update the app, or run `codeflower pull` where there is internet access.';
    },
    // No NO_BROWSER: with it the adapter offers only Claude's full-screen
    // /login instead of the `auth login` commands.
    async signedIn() {
      return Boolean(await this.authKind());
    },
    // Until the agent reports its login (`_auth/status_update`).
    async authKind() {
      if (!home) return undefined;
      if (await exists(join(home, '.credentials.json'))) return 'subscription';
      if (/"primaryApiKey"\s*:\s*"[^"]+"/.test(await readText(join(home, '.claude.json')))) return 'api_key';
      const env = (await readJson(join(home, 'settings.json')))?.env;
      if (env?.CLAUDE_CODE_OAUTH_TOKEN) return 'subscription';
      return env?.ANTHROPIC_API_KEY ? 'api_key' : undefined;
    },
    // The app config's key goes into the env of Claude Code's own
    // settings, which it applies to its sessions. A subscription login is kept.
    // A long-lived subscription token (`claude setup-token`, sk-ant-oat…, as
    // codeflower-gardener passes it in CI) goes in as CLAUDE_CODE_OAUTH_TOKEN,
    // and either replaces the other.
    async provideKey(key) {
      if (!home) throw new InvalidRequest('CLAUDE_CONFIG_DIR is not set');
      if (await exists(join(home, '.credentials.json'))) return 'kept the existing subscription login';
      const file = join(home, 'settings.json');
      const settings = (await readJson(file)) ?? {};
      if (settings.env !== undefined &&
          (!settings.env || typeof settings.env !== 'object' || Array.isArray(settings.env))) {
        throw new Error(`Expected env to be a JSON object in ${file}`);
      }
      const [variable, other] = key.startsWith(OAUTH_TOKEN_PREFIX)
        ? ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY']
        : ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'];
      if (settings.env?.[variable] === key && !(other in (settings.env ?? {}))) return undefined;
      const { [other]: _replaced, ...env } = settings.env ?? {};
      await writePrivate(file, `${JSON.stringify({ ...settings, env: { ...env, [variable]: key } }, null, 2)}\n`);
      return undefined;
    },
    // The login's quota as Claude Code's `/usage` reads it, for windows that
    // open a chat before its first turn. Only with a subscription token that
    // Claude Code has not let expire; it refreshes the token itself.
    async readUsage() {
      if (!home) return undefined;
      const oauth = (await readJson(join(home, '.credentials.json')))?.claudeAiOauth;
      if (typeof oauth?.accessToken !== 'string' || (Number.isFinite(oauth.expiresAt) && oauth.expiresAt <= Date.now())) {
        return undefined;
      }
      const response = await fetch(USAGE_URL, {
        headers: { authorization: `Bearer ${oauth.accessToken}`, 'anthropic-beta': 'oauth-2025-04-20' },
        signal: AbortSignal.timeout(USAGE_TIMEOUT_MS)
      });
      if (!response.ok) throw new Error(`${USAGE_URL} answered ${response.status}`);
      return response.json();
    },
    // Asks for the rate limit events, which the adapter otherwise passes on
    // only once a turn's first answer has started. Plans go to `plans/` in the
    // workspace (relative to the session's folder), where the user can open
    // and edit them: the default, `$CLAUDE_CONFIG_DIR/plans`, is next to the
    // login, which the bridge does not show.
    sessionMeta: {
      claudeCode: {
        emitRawSDKMessages: [{ type: 'rate_limit_event' }],
        options: { settings: { plansDirectory: 'plans' } }
      }
    },
    // An orchestrator's session (orchestrators.js), on every start of it: none of
    // Claude Code's tools but the web's, when the user allows it, and those of the
    // bridge's `executor` MCP server, allowed without asking; neither the
    // project's settings nor its CLAUDE.md (only the user's, where an API key
    // may be), and what it is told of its situation after Claude Code's prompt.
    orchestrator({ access, prompt }) {
      const web = access?.web ? ['WebSearch', 'WebFetch'] : [];
      return {
        claudeCode: { options: { tools: web, allowedTools: ['mcp__executor', ...web], settingSources: ['user'] } },
        systemPrompt: { append: prompt }
      };
    },
    // An executor's session (orchestrators.js), on every start of it: the
    // tools to work on the data and nothing else (no web, no subagents), the
    // workspace writable next to its own folder (the working folder, whose
    // CLAUDE.md is its prompt), and only the user's and that folder's settings.
    executor({ workspace }) {
      const tools = ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'NotebookEdit'];
      return {
        tools,
        meta: { claudeCode: { options: { tools, additionalDirectories: [workspace], settingSources: ['user', 'project'] } } }
      };
    },
    // Claude Code starts turns by itself, e.g. when a background command it said
    // it waits for ends. The adapter tells of them only to a client of AIR's
    // async tasks: as a task of type `turn`, spawned when the turn starts and
    // ended by a state update (its background commands come as tasks too).
    // With `backgroundSubagents`, a turn ends at its result while subagents it
    // started in the background still run (else the adapter holds the prompt
    // open until they end, and the chat looks busy); their permission requests
    // come after it, and the turn Claude Code starts when one ends is a task.
    // An AIR client gets subagents in the AIR draft form (agent.json).
    clientCapabilities: { _meta: { jetbrains: { air: { version: 1, capabilities: ['asyncTasks', 'backgroundSubagents'] } } } },
    // Its commands (commands.js): the adapter streams no output of them, so
    // they run through codeflower-cmd, which copies it to the bridge; not when
    // the user has a shell prefix of their own. Background commands' output
    // comes from their AIR task's file.
    commands: {
      env: ({ wrapper, environment }) => (environment.CLAUDE_CODE_SHELL_PREFIX ? {} : { CLAUDE_CODE_SHELL_PREFIX: wrapper })
    },
    // A subagent stops on its own like a chat, with a `session/cancel` of its
    // session, although the draft form grants no cancel: launch.js has the
    // adapter take it (stop-subagent.js).
    subagents: {
      cancel: (childId, summary) =>
        summary?.state === 'running' ? { method: 'session/cancel', params: { sessionId: childId } } : undefined
    },
    autonomousTurn(update) {
      if (typeof update?.asyncTaskId !== 'string') return undefined;
      if (update.sessionUpdate === 'async_task_spawned' && update.taskType === 'turn') return { id: update.asyncTaskId, started: true };
      const stopReason = update.sessionUpdate === 'async_task_state_update' ? TURN_END[update.state] : undefined;
      // The bridge ends only the turns it saw start.
      return stopReason ? { id: update.asyncTaskId, stopReason } : undefined;
    },
    // Plugins from Claude Code's marketplaces, fetched into a seed (plugins.js).
    plugins: claudePlugins({ descriptor, home, environment }),
    // Its own terminal UI on a chat (`codeflower attach`). It cannot share a
    // session with the adapter, so the bridge hands the chat over: the
    // adapter lets go of it, Claude Code resumes it, and the bridge follows
    // it through hooks and the transcript (mirror.js) until it quits.
    handoff: true,
    home,
    async tuiCommand({ sessionId, mode, settings, mcpConfig }) {
      return [
        descriptor.env.CLAUDE_CODE_EXECUTABLE,
        '--resume',
        sessionId,
        '--settings',
        JSON.stringify(settings),
        ...(mode ? ['--permission-mode', mode] : []),
        ...(mcpConfig ? ['--mcp-config', mcpConfig] : [])
      ];
    },
    // `codeflower tui`: its terminal UI alone in the sandbox, without the
    // bridge. resume: undefined (a new chat), 'last', 'pick', or a session id.
    async soloCommand({ resume, settings, mcpConfig }) {
      return [
        descriptor.env.CLAUDE_CODE_EXECUTABLE,
        '--settings',
        JSON.stringify(settings),
        ...(mcpConfig ? ['--mcp-config', mcpConfig] : []),
        ...(resume === 'last' ? ['--continue'] : resume === 'pick' ? ['--resume'] : resume ? ['--resume', resume] : [])
      ];
    },
    // The chat its terminal UI wrote last, for `codeflower tui` to say how to
    // open it again: its transcripts are named by session id.
    async lastSession({ cwd, since }) {
      if (!home) return undefined;
      const file = await newestFile(dirname(transcriptPath(home, cwd, 'x')), /\.jsonl$/, { since });
      return file?.name.slice(0, -'.jsonl'.length);
    },
    // It takes the config's MCP servers in its own form (mcp.js claudeMcpConfig).
    mcpConfigFile: true,
    // The image's copy is bound read-only and updated by the app.
    tuiEnv: { DISABLE_AUTOUPDATER: '1' },
    // What the sessions get from sessionMeta above, which the terminal UI never sees.
    tuiSettings: { plansDirectory: 'plans' },
    // Its first-run screens (theme, notes, trusting the folder) would take
    // the user's first keys: they were answered for the sandbox.
    async prepareTui({ cwd }) {
      if (!home) return;
      const file = join(home, '.claude.json');
      const config = (await readJson(file)) ?? {};
      const project = config.projects?.[cwd] ?? {};
      if (config.hasCompletedOnboarding && config.theme && project.hasTrustDialogAccepted) return;
      await writePrivate(
        file,
        `${JSON.stringify(
          {
            ...config,
            hasCompletedOnboarding: true,
            theme: config.theme ?? 'dark',
            projects: { ...config.projects, [cwd]: { ...project, hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } }
          },
          null,
          2
        )}\n`
      );
    }
  };
}
