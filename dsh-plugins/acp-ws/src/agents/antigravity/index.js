// Google's Antigravity CLI, which speaks ACP itself (`antigravity acp`). It is
// not in the image, whose terms would not allow passing it on: the app
// downloads it and binds it in (agent.json's `launch`), as `agy` on the PATH.
// Its home is ~/.gemini, which it has no variable for: the app's state folder
// for it (CODEFLOWER_ANTIGRAVITY_HOME) is that folder, so its terminal UI and
// the shell's `agy` see the same sign-in and chats.
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { exists, InvalidRequest, newestFile, readJson, readText, telemetryAllowed, writePrivate, writeShellWrapper } from '../support.js';

// Its sign-in with a Google account (`acp --login`, `agy login`).
const TOKEN_FILE = 'antigravity-cli/antigravity-oauth-token';
// The sign-in method its ACP server uses, as `authenticate` saves it.
const AUTH_STATE_FILE = 'antigravity-cli/cache/acp-auth-state.json';
const API_KEY_METHOD = 'gemini-api-key';
const CONVERSATIONS = 'antigravity-cli/conversations';
// Its terminal UI does not read the ACP server's method: a key needs this
// setting there, for the session only (never saved).
const KEY_SETTINGS = JSON.stringify({ modelProvider: 'gemini' });

export default function antigravity({ descriptor, home, launch, nodePath, environment }) {
  const env = { ...descriptor.env };
  // Off unless the app's config allows it (agents.antigravity.telemetry).
  const telemetry = telemetryAllowed(environment, descriptor.id);
  // The app config's key (provideKey), with no Google sign-in in the project.
  let keyed = false;
  const run = (...args) => (launch.endsWith('.js') ? [nodePath, launch, ...args] : [launch, ...args]);
  const tokenFile = home ? join(home, TOKEN_FILE) : undefined;
  const authStateFile = home ? join(home, AUTH_STATE_FILE) : undefined;
  // A Google sign-in: its token file, unless a failed refresh emptied it.
  const signedInWithGoogle = async () => {
    if (!tokenFile || !(await exists(tokenFile))) return false;
    const token = (await readText(tokenFile)).trim();
    return Boolean(token) && !/"token"\s*:\s*null/.test(token);
  };
  return {
    env,
    // Only its terminal sign-in (`acp --login`: a link, then the code pasted
    // back) works here. Its Google method needs a browser on this machine and
    // fails at once; its key method takes the key only from its environment,
    // which is config.yaml's (provideKey), and succeeds without one; Gemini
    // Enterprise (Application Default Credentials) is not supported yet.
    authMethods(methods) {
      return methods.filter((method) => method?.type === 'terminal');
    },
    async command() {
      return run('acp', ...(telemetry ? [] : ['--disable-telemetry']));
    },
    // The app downloads it and binds it in; says what is missing, if anything.
    async missing() {
      if (launch.endsWith('.js') || (await exists(launch))) return undefined;
      return 'Antigravity is not installed in this sandbox. The code flower app downloads it and binds it in ' +
        'when it starts a worker: update the app, or run `codeflower pull` where there is internet access.';
    },
    async signedIn() {
      return Boolean(await this.authKind());
    },
    async authKind() {
      if (await signedInWithGoogle()) return 'subscription';
      return keyed ? 'api_key' : undefined;
    },
    // The app config's key goes into its environment (GEMINI_API_KEY), and its
    // ACP server is set to the Gemini API key method, as `authenticate` would
    // set it. A Google sign-in is kept.
    async provideKey(key) {
      if (!home) throw new InvalidRequest('CODEFLOWER_ANTIGRAVITY_HOME is not set');
      if (await signedInWithGoogle()) return 'kept the existing Google sign-in';
      env.GEMINI_API_KEY = key;
      keyed = true;
      const state = await readJson(authStateFile);
      if (state?.methodId !== API_KEY_METHOD) {
        await writePrivate(authStateFile, `${JSON.stringify({ ...state, methodId: API_KEY_METHOD })}\n`);
      }
      return undefined;
    },
    // With no key in the app's config, the key method set by an earlier run
    // goes, so that Antigravity asks to sign in. The key itself was never
    // stored: only its method.
    async forgetPlaceholder() {
      if (!authStateFile || keyed) return false;
      const state = await readJson(authStateFile);
      if (state?.methodId !== API_KEY_METHOD) return false;
      await rm(authStateFile, { force: true });
      return true;
    },
    // The app's key proxy holds the key: Antigravity calls the Gemini API
    // there (it keeps the path, /antigravity/v1beta/…).
    useKeyProxy(url) {
      env.GOOGLE_GEMINI_BASE_URL = url;
    },
    // The same for `agy` typed in the sandbox's shell terminal, which needs
    // the key setting on its command line.
    async shellEnvironment() {
      if (!keyed) return {};
      return {
        PATH: await writeShellWrapper('agy', run('--settings', KEY_SETTINGS)),
        GEMINI_API_KEY: env.GEMINI_API_KEY,
        ...(env.GOOGLE_GEMINI_BASE_URL ? { GOOGLE_GEMINI_BASE_URL: env.GOOGLE_GEMINI_BASE_URL } : {})
      };
    },
    // `codeflower tui`: its terminal UI alone. Its telemetry is the account's
    // setting there (/config), which has no switch on the command line.
    // No chat terminals (tuiCommand): its terminal UI would write a chat the
    // ACP server holds, and the windows would not hear of its turns.
    async soloCommand({ resume }) {
      return run(
        ...(keyed ? ['--settings', KEY_SETTINGS] : []),
        ...(resume === 'last' ? ['--continue'] : resume && resume !== 'pick' ? ['--conversation', resume] : [])
      );
    },
    // The chat its terminal UI changed last: one database per conversation.
    async lastSession({ since }) {
      if (!home) return undefined;
      const file = await newestFile(join(home, CONVERSATIONS), /^[0-9a-f-]{36}\.db$/, { since });
      return file?.name.slice(0, -'.db'.length);
    }
  };
}
