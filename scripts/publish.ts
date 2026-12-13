#!/usr/bin/env npx tsx
/**
 * Unified release pipeline. Publishes to GitHub, npm, and Chrome Web Store.
 *
 * Prerequisites:
 *   1. Run `npm run version.bump <patch|minor|major> "message"` first
 *   2. Run `npm run cws.auth` once to set up CWS credentials
 *
 * Usage:
 *   npm run publish                  # full release: github + npm + cws
 *   npm run publish -- --dry         # pre-flight checks + shim build + npm publish --dry-run, pushes nothing
 *   npm run publish -- --no-release  # everything except the GitHub release
 *   npm run publish -- --skip-ci-wait # run `npm test` locally instead of waiting for CI (loud warning)
 *
 * Pipeline (STEPS in publish-ci.ts; a re-run resumes at the first incomplete step):
 *   0. Pre-flight: CWS auth, npm login, branch is main, clean tree, HEAD is a bump commit
 *      (HEAD^ == origin/main, or HEAD == origin/main on a re-run) touching only bump files.
 *      Then build the four shim binaries, stage the four platform packages and `npm publish --dry-run` all six packages.
 *   1. push-main       git push origin main
 *   2. wait-ci         poll the check runs of HEAD until the 9 gated `unit (...)` runs are green
 *   3. tag             git tag v<ver> (skipped if already on HEAD)
 *   4. publish-platforms  npm publish the four `supersurf-mcp-<platform>-<arch>` shim packages (each skipped if already on npm)
 *   5. publish-daemon  npm publish (skipped if already on npm)
 *   6. publish-server  npm publish (skipped if already on npm)
 *   7. push-tag        git push origin refs/tags/v<ver> (that one tag, never --tags)
 *   8. github-release  compile the four supersurf binaries, create the release, upload them
 *                      (docs/install.sh downloads these)
 *   9. cws             build extension zip + upload + publish to CWS
 *
 * Tags are created here, not by version.bump, so they only exist for versions
 * that were actually shipped.
 */

import { readFileSync, existsSync, statSync, createReadStream, mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { resolve } from 'path';
import { execSync, execFileSync } from 'child_process';
import { runReleaseTests } from './release-gate';
import { NPM_PACKAGES, PLATFORM_PACKAGES, npmPublishState, publishNpmPackage, publishPlatformPackages, prepareShimBinaries } from './publish-npm';
import { stagePlatformPackages, type StagedPackage } from './platform-packages';
import { STEPS, waitForCi, nonBumpFiles, type StepName } from './publish-ci';

// ── ANSI ─────────────────────────────────────────────────────

const green = '\x1b[32m';
const yellow = '\x1b[33m';
const cyan = '\x1b[36m';
const red = '\x1b[31m';
const dim = '\x1b[2m';
const bold = '\x1b[1m';
const reset = '\x1b[0m';

const ok = (msg: string) => console.log(`  ${green}✓${reset} ${msg}`);
const fail = (msg: string) => console.error(`  ${red}✗${reset} ${msg}`);
const info = (msg: string) => console.log(`  ${cyan}→${reset} ${msg}`);
const warn = (msg: string) => console.log(`  ${yellow}!${reset} ${msg}`);

// ── Config ───────────────────────────────────────────────────

const root = resolve(__dirname, '..');
const extDir = resolve(root, 'extension');
const tokenPath = resolve(root, '.cws-token');
const zipPath = resolve(extDir, 'supersurf-extension.zip');

// GITHUB_API_TOKEN lives in the gitignored repo-root .env, not the shell
// environment: an exported var is inherited by every process the user starts,
// including every npm lifecycle script in node_modules. Read here so the token
// is in scope only for a release. A real shell env var still wins.
if (!process.env.GITHUB_API_TOKEN && existsSync(resolve(root, '.env'))) {
  const line = readFileSync(resolve(root, '.env'), 'utf8')
    .split('\n')
    .find((l) => /^\s*GITHUB_API_TOKEN\s*=/.test(l));
  if (line) {
    process.env.GITHUB_API_TOKEN = line
      .slice(line.indexOf('=') + 1)
      .trim()
      .replace(/^['"]|['"]$/g, '');
  }
}

const EXTENSION_ID = 'falcdhojcinkkbffgnipppcdoaehgpek';
const REPO = 'LiquidBuiltIt/Supersurf';
const cliBuildDir = resolve(root, 'cli', 'build');
// Asset names are a contract with docs/install.sh, which builds the filename
// from `uname` output as `supersurf-<os>-<arch>`. Renaming one side breaks
// every install command already published.
const BINARY_TARGETS = ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'];
const isDry = process.argv.includes('--dry');
const noRelease = process.argv.includes('--no-release');
const skipCiWait = process.argv.includes('--skip-ci-wait');
if (process.argv.includes('--no-github')) {
  console.error('--no-github was renamed --no-release: it now skips only the GitHub release (main is still pushed, CI awaited, the tag pushed).');
  process.exit(1);
}

const git = (cmd: string) => execSync(cmd, { cwd: root, encoding: 'utf8' }).trim();
const run = (cmd: string) => execSync(cmd, { cwd: root, stdio: 'inherit' });

// ── Result tracking ──────────────────────────────────────────

const results = Object.fromEntries(STEPS.map((s) => [s, 'pending'])) as Record<StepName, 'pending' | 'success' | 'failed' | 'skipped'>;
const errors: Record<string, string> = {};

function recordFailure(step: StepName, error: unknown) {
  results[step] = 'failed';
  errors[step] = error instanceof Error ? error.message : String(error);
  fail(`${step}: ${errors[step]}`);
}

// ── CWS helpers ──────────────────────────────────────────────

function loadCWSCredentials() {
  const credsPath = resolve(root, 'client_secret_561052999589-nvnmjf166s07qv5bo0fonqhueml8itoa.apps.googleusercontent.com.json');
  if (!existsSync(credsPath)) {
    throw new Error('CWS client credentials not found. Place client_secret_*.json in project root.');
  }
  const creds = JSON.parse(readFileSync(credsPath, 'utf8')).installed;
  return { clientId: creds.client_id, clientSecret: creds.client_secret };
}

async function getAccessToken(clientId: string, clientSecret: string, refreshToken: string): Promise<string> {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  });
  const data = await res.json() as any;
  if (data.error) {
    throw new Error(`Token refresh failed: ${data.error_description || data.error}`);
  }
  return data.access_token;
}

async function cwsUpload(token: string): Promise<void> {
  const zipBuffer = readFileSync(zipPath);
  const res = await fetch(
    `https://www.googleapis.com/upload/chromewebstore/v1.1/items/${EXTENSION_ID}`,
    {
      method: 'PUT',
      headers: {
        'Authorization': `Bearer ${token}`,
        'x-goog-api-version': '2',
      },
      body: zipBuffer,
    }
  );
  const data = await res.json() as any;
  if (data.uploadState === 'FAILURE') {
    const details = (data.itemError || []).map((e: any) => e.error_detail).join('; ');
    throw new Error(`Upload rejected: ${details}`);
  }
}

async function cwsPublish(token: string): Promise<void> {
  const res = await fetch(
    `https://www.googleapis.com/chromewebstore/v1.1/items/${EXTENSION_ID}/publish`,
    {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'x-goog-api-version': '2',
        'Content-Length': '0',
      },
    }
  );
  const data = await res.json() as any;
  if (data.error) {
    throw new Error(data.error.message);
  }
  const status = data.status?.[0] || 'OK';
  if (status !== 'OK' && status !== 'PUBLISHED_WITH_FRICTION_WARNING') {
    const details = (data.statusDetail || []).join('; ');
    throw new Error(`Publish status: ${status}. ${details}`);
  }
  if (data.statusDetail?.length) {
    for (const detail of data.statusDetail) {
      warn(detail);
    }
  }
}

// ── Pre-flight checks ────────────────────────────────────────

async function preflight(): Promise<{ version: string; cwsToken: string; clientId: string; clientSecret: string }> {
  console.log(`\n${bold}Pre-flight checks${reset}\n`);

  // 1. CWS credentials
  const { clientId, clientSecret } = loadCWSCredentials();
  ok('CWS client credentials found');

  if (!existsSync(tokenPath)) {
    console.error(`\n${red}.cws-token not found.${reset} Run auth setup first:`);
    console.error(`  ${cyan}npm run cws.auth${reset}\n`);
    process.exit(1);
  }
  const { refresh_token } = JSON.parse(readFileSync(tokenPath, 'utf8'));

  // Verify token actually works
  await getAccessToken(clientId, clientSecret, refresh_token);
  ok('CWS refresh token valid');

  // 2. npm registry auth — must be logged in to publish daemon + server
  try {
    const npmUser = execSync('npm whoami --registry=https://registry.npmjs.org/', {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    ok(`npm logged in as ${npmUser}`);
  } catch {
    console.error(`\n${red}Not logged in to npm.${reset} Run:`);
    console.error(`  ${cyan}npm login${reset}\n`);
    process.exit(1);
  }

  // 3. Git checks
  {
    const branch = git('git rev-parse --abbrev-ref HEAD');
    if (branch !== 'main') {
      console.error(`\n${red}Releases run on main, but the current branch is "${branch}".${reset}\n`);
      process.exit(1);
    }
    ok('On main');

    const status = git('git status --porcelain');
    if (status) {
      console.error(`\n${red}Working tree is dirty.${reset} Stage your changes and run version.bump first:`);
      console.error(`  ${cyan}npm run version.bump <patch|minor|major> "message"${reset}\n`);
      console.error(`${dim}${status}${reset}\n`);
      process.exit(1);
    }
    ok('Working tree clean');

    const headMsg = git('git log --oneline -1 --format=%s');
    const versionMatch = headMsg.match(/^v(\d+\.\d+\.\d+)/);
    if (!versionMatch) {
      console.error(`\n${red}HEAD commit is not a version bump.${reset}`);
      console.error(`  Last commit: "${headMsg}"`);
      console.error(`  Run ${cyan}npm run version.bump <patch|minor|major> "message"${reset} first.\n`);
      process.exit(1);
    }
    ok(`HEAD is version bump: v${versionMatch[1]}`);

    // Tag may or may not exist yet — version.bump no longer creates it.
    // If a tag with this version exists, it must point at HEAD (otherwise
    // we'd be re-using a version number for a different commit).
    const headSha = git('git rev-parse HEAD');
    let existingTagSha: string | null = null;
    try {
      existingTagSha = git(`git rev-parse v${versionMatch[1]}`);
    } catch { /* tag does not exist — that's the normal case */ }

    if (existingTagSha && existingTagSha !== headSha) {
      console.error(`\n${red}Tag v${versionMatch[1]} already exists but points elsewhere.${reset}`);
      console.error(`  Tag points to: ${existingTagSha.slice(0, 8)}`);
      console.error(`  HEAD is:       ${headSha.slice(0, 8)}`);
      console.error(`  Bump to a new version or delete the conflicting tag.\n`);
      process.exit(1);
    }
    if (existingTagSha) {
      ok(`Tag v${versionMatch[1]} already on HEAD (idempotent re-run)`);
    } else {
      ok(`No conflicting tag for v${versionMatch[1]}`);
    }

    // The bump commit is pushed first and CI runs on it, so HEAD must be exactly one commit on top of
    // origin/main (first run) or already origin/main (re-run after a partial failure).
    execSync('git fetch origin', { cwd: root, stdio: 'ignore' });
    const originMain = git('git rev-parse origin/main');
    if (headSha !== originMain && git('git rev-parse HEAD^') !== originMain) {
      console.error(`\n${red}HEAD is not a single bump commit on top of origin/main.${reset}`);
      console.error(`  origin/main: ${originMain.slice(0, 8)}`);
      console.error(`  Pull or rebase so the bump commit is the only commit not on origin/main.\n`);
      process.exit(1);
    }
    ok(headSha === originMain ? 'HEAD is origin/main (re-run)' : 'HEAD is one commit ahead of origin/main');

    const extra = nonBumpFiles(git('git diff --name-only HEAD^ HEAD').split('\n').filter(Boolean));
    if (extra.length) {
      console.error(`\n${red}The bump commit touches files a bump may not touch:${reset}`);
      console.error(`${dim}${extra.join('\n')}${reset}\n`);
      process.exit(1);
    }
    ok('Bump commit touches only bump files');
  }

  // 4. Verify package versions match
  const version = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).version;
  const serverVersion = JSON.parse(readFileSync(resolve(root, 'server/package.json'), 'utf8')).version;
  const extVersion = JSON.parse(readFileSync(resolve(extDir, 'manifest.json'), 'utf8')).version;
  // The CLI's version is not cosmetic: it is compiled into the binary and used
  // as the npx pin, so `supersurf mcp` launches `supersurf-mcp@<this number>`.
  // A CLI lagging the rest of the release ships a binary that fetches the
  // previous server.
  const cliVersion = JSON.parse(readFileSync(resolve(root, 'cli/package.json'), 'utf8')).version;
  if (serverVersion !== version || extVersion !== version || cliVersion !== version) {
    console.error(`\n${red}Version mismatch across packages:${reset}`);
    console.error(`  Root:      ${version}`);
    console.error(`  Server:    ${serverVersion}`);
    console.error(`  Extension: ${extVersion}`);
    console.error(`  CLI:       ${cliVersion}\n`);
    process.exit(1);
  }
  ok(`All packages at v${version}`);

  // 5. Which packages are already on npm at this version. Not an error: a re-run after a partial
  // release resumes and skips them. An unverifiable registry state is one: it must not fail open.
  for (const pkg of [...PLATFORM_PACKAGES.map((name) => ({ name })), ...NPM_PACKAGES]) {
    try {
      ok(`${pkg.name}@${version} ${npmPublishState(pkg.name, version) === 'published' ? 'is already on npm (will be skipped)' : 'is not on npm yet'}`);
    } catch (err) {
      console.error(`\n${red}Could not determine whether ${pkg.name}@${version} is published.${reset}`);
      console.error(`  ${dim}${(err as Error).message.split('\n').slice(-3).join('\n  ')}${reset}`);
      console.error(`  Refusing to release on an unverified version.\n`);
      process.exit(1);
    }
  }

  // 6. GitHub token — the CI wait reads check runs with it, and the release assets are what
  // `install.sh` downloads, so a release without them is a published install command that 404s.
  const needsToken = !noRelease || !skipCiWait;
  if (needsToken && !process.env.GITHUB_API_TOKEN) {
    console.error(`\n${red}GITHUB_API_TOKEN is not set.${reset} CI cannot be checked and the release assets cannot be uploaded without it.`);
    console.error(`  Create a token with ${cyan}contents: write${reset} on ${REPO}, then add it to ${cyan}.env${reset} at the repo root:`);
    console.error(`  ${cyan}GITHUB_API_TOKEN=...${reset}\n`);
    process.exit(1);
  }
  if (needsToken) ok('GITHUB_API_TOKEN present');

  return { version, cwsToken: refresh_token, clientId, clientSecret };
}

// ── Pipeline steps ───────────────────────────────────────────

const headSha = () => git('git rev-parse HEAD');

function pushMain() {
  info('Pushing main...');
  run('git push origin main');
  ok('main is on origin');
}

async function waitCi() {
  if (skipCiWait) {
    warn(`${bold}--skip-ci-wait: NOT waiting for CI.${reset} Running the local test gate instead; CI never saw this release.`);
    await runReleaseTests(root);
    ok('npm test passed');
    return;
  }
  info(`Waiting for CI on ${headSha().slice(0, 8)} (polls every 30 s, gives up after 60 min)...`);
  const v = await waitForCi({ sha: headSha(), token: process.env.GITHUB_API_TOKEN, log: info });
  ok(v.detail);
}

function tagHead(version: string) {
  const tag = `v${version}`;
  // Pre-flight verified that an existing tag points at HEAD.
  try {
    git(`git rev-parse ${tag}`);
    ok(`Tag ${tag} already on HEAD`);
  } catch {
    run(`git tag ${tag}`);
    ok(`Created tag ${tag}`);
  }
}

function pushTag(version: string) {
  // One ref, never --tags: other local tags must not leave the machine.
  info(`Pushing tag v${version}...`);
  execFileSync('git', ['push', 'origin', `refs/tags/v${version}`], { cwd: root, stdio: 'inherit' });
  ok(`Tag v${version} is on origin`);
}

/**
 * Compile the four `supersurf` binaries and attach them to the GitHub release
 * for this tag.
 *
 * This runs AFTER `npm publish`, not before. Each binary pins its npx calls to
 * its own version, so a downloadable binary whose `supersurf-mcp@<version>` is
 * not on the registry yet is a binary that fails on first run. Publishing npm
 * first makes that window zero.
 *
 * `docs/install.sh` resolves an asset by `supersurf-<os>-<arch>`, built from
 * `uname` output, and it reads `releases/latest/download/`. That is the whole
 * contract: the names below and the release not being a draft.
 */
async function publishGitHubRelease(version: string) {
  const tag = `v${version}`;
  const token = process.env.GITHUB_API_TOKEN;
  const api = async (url: string, init: RequestInit = {}, allow404 = false) => {
    const res = await fetch(url, {
      ...init,
      headers: {
        'Authorization': `Bearer ${token}`,
        'Accept': 'application/vnd.github+json',
        ...(init.headers ?? {}),
      },
    });
    if (allow404 && res.status === 404) return null;
    if (!res.ok) throw new Error(`${init.method ?? 'GET'} ${url} -> ${res.status} ${await res.text()}`);
    return res.json() as any;
  };

  // A re-run reuses the release and uploads only the assets it lacks.
  let release = await api(`https://api.github.com/repos/${REPO}/releases/tags/${tag}`, {}, true);
  const have = new Set<string>((release?.assets ?? []).map((a: any) => a.name));
  const missing = BINARY_TARGETS.filter((t) => !have.has(`supersurf-${t}`));
  if (release && !missing.length) {
    ok(`Release ${tag} already has all ${BINARY_TARGETS.length} assets`);
    return;
  }

  info('Compiling supersurf binaries...');
  run('npm run build.cli');

  for (const target of BINARY_TARGETS) {
    const path = resolve(cliBuildDir, `supersurf-${target}`);
    if (!existsSync(path)) throw new Error(`missing binary: ${path}`);
  }
  ok(`Compiled ${BINARY_TARGETS.length} binaries`);

  if (!release) {
    info(`Creating GitHub release ${tag}...`);
    release = await api(`https://api.github.com/repos/${REPO}/releases`, {
      method: 'POST',
      body: JSON.stringify({ tag_name: tag, name: tag, generate_release_notes: true }),
    });
    ok(`Release ${tag} created`);
  }

  for (const target of missing) {
    const name = `supersurf-${target}`;
    const path = resolve(cliBuildDir, name);
    const size = statSync(path).size;
    info(`Uploading ${name} (${Math.round(size / 1024 / 1024)} MB)...`);
    // The upload host is uploads.github.com, not api.github.com, and it
    // wants the raw bytes with an explicit length — it does not accept
    // chunked transfer encoding.
    await api(`https://uploads.github.com/repos/${REPO}/releases/${release.id}/assets?name=${name}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(size) },
      body: createReadStream(path) as any,
      duplex: 'half',
    } as RequestInit);
    ok(`${name} uploaded`);
  }
}

function publishNpm(step: 'publish-daemon' | 'publish-server', version: string) {
  const pkg = NPM_PACKAGES[step === 'publish-daemon' ? 0 : 1];
  const outcome = publishNpmPackage(root, pkg, version, (cmd, cwd) => {
    info(`Publishing ${cwd.slice(root.length + 1)} to npm...`);
    execSync(cmd, { cwd, stdio: 'inherit' });
  });
  if (outcome === 'skipped') {
    results[step] = 'skipped';
    ok(`${pkg.name}@${version} already on npm, skipped`);
  } else ok(`${pkg.name} published to npm`);
}

async function publishCWS(clientId: string, clientSecret: string, refreshToken: string) {
  info('Building extension...');
  run('npm run build.extension');
  execSync(
    `cd "${extDir}" && rm -f supersurf-extension.zip && zip -r supersurf-extension.zip manifest.json dist/ assets/ -x "*.DS_Store"`,
    { stdio: 'inherit' },
  );

  info('Uploading to Chrome Web Store...');
  const token = await getAccessToken(clientId, clientSecret, refreshToken);
  await cwsUpload(token);
  ok('Extension uploaded');

  info('Publishing on Chrome Web Store...');
  await cwsPublish(token);
  ok('Extension published');
}

// ── Summary ──────────────────────────────────────────────────

function printSummary(version: string) {
  const failed = Object.entries(results).filter(([, s]) => s === 'failed');

  console.log(`\n${bold}Release v${version} — Summary${reset}\n`);

  for (const [step, status] of Object.entries(results)) {
    const icon = status === 'success' ? `${green}✓${reset}` :
                 status === 'failed'  ? `${red}✗${reset}` :
                 status === 'skipped' ? `${yellow}-${reset}` :
                 `${dim}?${reset}`;
    console.log(`  ${icon} ${step}`);
  }

  if (failed.length === 0) {
    console.log(`\n${green}All targets published successfully.${reset}\n`);
    return;
  }

  console.log(`\n${yellow}${failed.length} step(s) failed.${reset} ${cyan}npm run publish${reset} again resumes at the first incomplete step; finished steps are skipped.\n`);
  for (const [step] of failed) console.log(`  ${red}${step}${reset}: ${errors[step]}`);
  if (results['github-release'] === 'failed') console.log(`\n  ${dim}Or attach cli/build/supersurf-* to the release by hand: https://github.com/${REPO}/releases/tag/v${version}${reset}`);
  if (results['cws'] === 'failed') console.log(`\n  ${dim}Or upload by hand:${reset} ${cyan}npm run cws.publish${reset}`);
  console.log('');
  process.exit(1);
}

// ── Main ─────────────────────────────────────────────────────

async function main() {
  const { version, cwsToken, clientId, clientSecret } = await preflight();

  // Before --dry exits and before any push: a missing Go toolchain or a bad binary must stop the
  // release while nothing has left the machine.
  info('Building the shim binaries into server/bin (linux and darwin, amd64 and arm64)...');
  try {
    prepareShimBinaries();
  } catch (err) {
    fail((err as Error).message);
    process.exit(1);
  }
  ok('Shim binaries built and checked');

  // One package per target, each holding only its own binary; supersurf-mcp lists them as optionalDependencies.
  const staged: StagedPackage[] = stagePlatformPackages({ version, outDir: mkdtempSync(resolve(tmpdir(), 'supersurf-platform-')) });
  ok(`Staged ${staged.length} platform packages`);

  // `npm publish --dry-run` runs each package's prepublishOnly, so a broken package stops the
  // release here, not after the daemon is already on npm. Skipped for a package already published.
  for (const pkg of NPM_PACKAGES) {
    if (npmPublishState(pkg.name, version) === 'published') continue;
    info(`npm publish --dry-run in ${pkg.dir}...`);
    try {
      execSync('npm publish --dry-run', { cwd: resolve(root, pkg.dir), stdio: 'inherit' });
    } catch (err) {
      fail(`npm publish --dry-run failed in ${pkg.dir}: ${(err as Error).message}`);
      process.exit(1);
    }
  }
  for (const pkg of staged) {
    if (npmPublishState(pkg.name, version) === 'published') continue;
    info(`npm publish --dry-run for ${pkg.name}...`);
    try {
      execSync('npm publish --dry-run', { cwd: pkg.dir, stdio: 'inherit' });
    } catch (err) {
      fail(`npm publish --dry-run failed for ${pkg.name}: ${(err as Error).message}`);
      process.exit(1);
    }
  }
  ok('npm publish --dry-run passed');

  if (isDry) {
    console.log(`\n${green}All pre-flight checks passed.${reset} Run without --dry to publish.\n`);
    process.exit(0);
  }

  // ── Deployment timer — 10s window to abort with Ctrl-C ──
  console.log(`\n${bold}${yellow}About to publish v${version} to GitHub + npm + Chrome Web Store.${reset}`);
  console.log(`${dim}Press Ctrl-C within 10 seconds to abort.${reset}\n`);
  for (let i = 10; i > 0; i--) {
    process.stdout.write(`\r  ${cyan}→${reset} Deploying in ${bold}${i}${reset}s... `);
    await new Promise((r) => setTimeout(r, 1000));
  }
  process.stdout.write(`\r  ${green}✓${reset} Deploying now.            \n`);

  console.log(`\n${bold}Publishing v${version}${reset}\n`);

  const handlers: Record<StepName, () => void | Promise<void>> = {
    'push-main': pushMain,
    'wait-ci': waitCi,
    'tag': () => tagHead(version),
    // Before the server: it lists them as optionalDependencies, so a server on npm with no platform package installs no shim.
    'publish-platforms': () => {
      const out = publishPlatformPackages(staged, version, (cmd, cwd) => {
        info(`Publishing ${cwd.slice(cwd.lastIndexOf('/') + 1)} to npm...`);
        execSync(cmd, { cwd, stdio: 'inherit' });
      });
      if (out.every(([, o]) => o === 'skipped')) results['publish-platforms'] = 'skipped';
      for (const [name, o] of out) ok(`${name}@${version} ${o === 'skipped' ? 'already on npm, skipped' : 'published to npm'}`);
    },
    'publish-daemon': () => publishNpm('publish-daemon', version),
    'publish-server': () => publishNpm('publish-server', version),
    'push-tag': () => pushTag(version),
    // Only reached after push-tag succeeded: a failure there stops the run. After npm on purpose:
    // each binary pins its npx calls to its own version, so it needs the package on the registry.
    'github-release': async () => {
      if (noRelease) { results['github-release'] = 'skipped'; return; }
      await publishGitHubRelease(version);
    },
    'cws': () => publishCWS(clientId, clientSecret, cwsToken),
  };
  // A failure up to push-tag stops the run (a re-run resumes there). The release and CWS are independent.
  const independent = new Set<StepName>(['github-release', 'cws']);
  for (const step of STEPS) {
    try {
      await handlers[step]();
      if (results[step] === 'pending') results[step] = 'success';
    } catch (err) {
      recordFailure(step, err);
      if (!independent.has(step)) break;
    }
  }

  printSummary(version);
}

main().catch((err) => {
  console.error(`${red}Unexpected error: ${err.message}${reset}`);
  process.exit(1);
});
