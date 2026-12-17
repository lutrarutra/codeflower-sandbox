// Pins the Antigravity CLI release that Google's release manifests name (its
// newest) in the Dockerfile's ARG defaults: the version, and each Linux
// archive's URL and sha512. codeflower-agents downloads and checks it from
// /opt/codeflower/agents.json, which the Dockerfile writes from them.
//   node scripts/antigravity-pin.mjs MANIFESTS_URL Dockerfile
import { readFile, writeFile } from 'node:fs/promises';

const [base, dockerfile] = process.argv.slice(2);
if (!base || !dockerfile) {
  console.error('usage: antigravity-pin.mjs MANIFESTS_URL Dockerfile');
  process.exit(2);
}

// Google's platform name, and the ARGs' suffix.
const PLATFORMS = { linux_amd64: 'AMD64', linux_arm64: 'ARM64' };

async function manifest(platform) {
  const response = await fetch(`${base}/${platform}.json`);
  if (!response.ok) throw new Error(`${platform}: HTTP ${response.status}`);
  const { version, url, sha512 } = await response.json();
  if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) throw new Error(`${platform}: no version`);
  if (!/^https:\/\/storage\.googleapis\.com\/\S+\.tar\.gz$/.test(url ?? '')) throw new Error(`${platform}: unexpected URL ${url}`);
  if (!/^[0-9a-f]{128}$/.test(sha512 ?? '')) throw new Error(`${platform}: no sha512`);
  return { version, url, sha512 };
}

const releases = Object.fromEntries(await Promise.all(Object.entries(PLATFORMS).map(async ([platform, suffix]) => [suffix, await manifest(platform)])));
const versions = new Set(Object.values(releases).map((release) => release.version));
if (versions.size !== 1) throw new Error(`The platforms name different versions: ${[...versions].join(', ')}`);
const [version] = versions;

let text = await readFile(dockerfile, 'utf8');
const set = (name, value) => {
  const pattern = new RegExp(`^ARG ${name}=.*$`, 'm');
  if (!pattern.test(text)) throw new Error(`${dockerfile} has no ARG ${name}=`);
  text = text.replace(pattern, `ARG ${name}=${value}`);
};
set('ANTIGRAVITY_VERSION', version);
for (const [suffix, release] of Object.entries(releases)) {
  set(`ANTIGRAVITY_URL_${suffix}`, release.url);
  set(`ANTIGRAVITY_SHA512_${suffix}`, release.sha512);
}
await writeFile(dockerfile, text);
console.log(`Antigravity CLI ${version}`);
