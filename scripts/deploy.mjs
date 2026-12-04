#!/usr/bin/env node
/**
 * deploy.mjs — put a release of this repository on a stage.
 *
 * THIS FILE IS IDENTICAL IN EVERY DEPICK REPOSITORY. Do not edit it in one repo only: change
 * it, copy it (with scripts/lib/deploy-runs.mjs and tests/deploy-runs.test.mjs) to the
 * others. Everything repo-specific lives in package.json under "depickDeploy":
 *
 *   "depickDeploy": {
 *     "repo": "depick-official/<repo>",
 *     "imagePipeline": true,          // true: a build.yml image must exist before a deploy
 *                                     // (backend, agent); false: the deploy workflow builds
 *     "versionEndpoint": false,       // true: GET https://<host>/version reports the version
 *     "stages": {                     // menu order = release order
 *       "uat":  { "branch": "dev",  "host": "uat.example", "live": false, "note": "…" },
 *       "prod": { "branch": "main", "host": "example",     "live": true,  "note": "…" }
 *     }
 *   }
 *
 *   npm run deploy                         ask stage and version, confirm, deploy, follow
 *   npm run deploy -- uat v1.2.3           same, with the answers given up front
 *   npm run deploy -- uat v1.2.3 --yes     no questions (scripts, CI)
 *   npm run deploy -- --dry-run            every check, nothing dispatched
 *
 * Needs only Node and the GitHub CLI (`gh auth login`). Works the same on Windows, macOS
 * and Linux. Nothing here touches a server: this script checks that the tag can be deployed,
 * then starts the `deploy` GitHub Actions workflow, which re-checks everything and does the
 * actual work. Each stage's current version is read from the newest successful deploy run
 * (deploy.yml names its runs "deploy <tag> to <stage>").
 *
 * Rules enforced (the workflow enforces the same ones):
 *   dev, uat  take a vX.Y.Z tag that sits on `dev`
 *   prod      takes a vX.Y.Z tag that sits on `main`  (release = merge dev -> main by PR)
 *   with imagePipeline: the tag's image must have been built by build.yml (on tag push)
 * `live` stages have real users: they ask you to type the stage name and warn when uat is
 * not running the tag.
 */
import { execFile, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { lastDeployedFromRuns, pickFreshRun } from './lib/deploy-runs.mjs';

const PKG = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const CFG = PKG.depickDeploy;
if (!CFG?.repo || !CFG?.stages || !Object.keys(CFG.stages).length) {
  console.error('package.json needs a "depickDeploy" block: { repo, imagePipeline, versionEndpoint, stages: { <stage>: { branch, host, live, note } } }');
  process.exit(2);
}
const REPO = CFG.repo;
const IMAGE_PIPELINE = CFG.imagePipeline !== false;
const VERSION_ENDPOINT = CFG.versionEndpoint === true;
const STAGES = CFG.stages;
const STAGE_NAMES = Object.keys(STAGES);
const HAS_UAT = Boolean(STAGES.uat);
const TAG_RE = /^v\d+\.\d+\.\d+$/;
const CANDIDATES = 12; // how many release tags to inspect for the picker

const run = promisify(execFile);
const color = stdout.isTTY && !process.env.NO_COLOR;
const c = {
  bold: (s) => (color ? `\x1b[1m${s}\x1b[0m` : s),
  dim: (s) => (color ? `\x1b[2m${s}\x1b[0m` : s),
  green: (s) => (color ? `\x1b[32m${s}\x1b[0m` : s),
  yellow: (s) => (color ? `\x1b[33m${s}\x1b[0m` : s),
  red: (s) => (color ? `\x1b[31m${s}\x1b[0m` : s),
  cyan: (s) => (color ? `\x1b[36m${s}\x1b[0m` : s),
};
const say = (s = '') => console.log(s);
const warn = (s) => console.log(c.yellow('! ') + s);
const ok = (s) => console.log(c.green('✓ ') + s);

class Stop extends Error {} // a clean, explained exit; nothing was dispatched

// ---------------------------------------------------------------- arguments
const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--')));
const positional = args.filter((a) => !a.startsWith('--'));
if (flags.has('--help') || flags.has('-h')) {
  say(`usage: npm run deploy -- [${STAGE_NAMES.join('|')}] [vX.Y.Z] [--yes] [--no-watch] [--dry-run]

  no arguments     asks stage and version, shows what will change, asks to confirm
  --yes            skips the confirmation (scripts). Live stages still refuse a tag that
                   uat is not running unless you also pass --i-know-it-is-not-on-uat
  --no-watch       returns right after the workflow is started
  --dry-run        runs every check and prints the command, dispatches nothing

Stages (release order): ${STAGE_NAMES.map((s) => `${s} — ${STAGES[s].note}`).join('; ')}.
Live stages ask you to type the stage name and warn if uat is not running the tag.
Rules: dev/uat deploy tags that sit on dev; prod deploys tags that sit on main (release =
merge dev into main through a PR).${IMAGE_PIPELINE ? ` A tag must have been built by build.yml first
(automatic on 'git push origin vX.Y.Z').` : ' The deploy workflow builds the tag itself.'} Rollback = deploy the previous tag.`);
  process.exit(0);
}
const YES = flags.has('--yes');
const WATCH = !flags.has('--no-watch');
const DRY = flags.has('--dry-run');
const PROD_UNVERIFIED_OK = flags.has('--i-know-it-is-not-on-uat');
for (const f of flags) {
  if (!['--yes', '--no-watch', '--dry-run', '--i-know-it-is-not-on-uat'].includes(f)) {
    die(`unknown flag ${f}. Try --help`);
  }
}

// ---------------------------------------------------------------- helpers
function die(msg) {
  console.error(c.red('✗ ') + msg);
  process.exit(1);
}

/** gh with JSON output. Throws {status, stderr} on failure. */
async function gh(...a) {
  try {
    const { stdout: out } = await run('gh', a, { encoding: 'utf8', maxBuffer: 64 << 20, windowsHide: true });
    return out.trim() ? JSON.parse(out) : null;
  } catch (e) {
    if (e.code === 'ENOENT') {
      die(`GitHub CLI (gh) is not installed. Install it, then run 'gh auth login':
    Windows   winget install GitHub.cli
    macOS     brew install gh
    other     https://cli.github.com`);
    }
    e.stderr = String(e.stderr || '');
    throw e;
  }
}
const ghText = async (...a) => (await run('gh', a, { encoding: 'utf8', maxBuffer: 64 << 20, windowsHide: true })).stdout;

/** gh run list filtered by workflow name on our side: `-w <name>` only resolves workflows
 *  that exist on the repo's default branch, and this repo's `main` lags behind `dev`. */
async function listRuns(workflowName, limit, fields) {
  const runs = await gh('run', 'list', '-R', REPO, '-L', String(limit), '--json', `workflowName,${fields}`);
  return runs.filter((r) => r.workflowName === workflowName);
}

/** What each stage runs, per stage: `{version, source}` or `{error}`. With a public host it
 *  is read from GET /version; without one (this service) it is the newest successful deploy
 *  run per stage, read from the run names deploy.yml sets ("deploy <tag> to <stage>"). A
 *  break-glass deploy made by hand on the VPS is invisible to the latter, hence `source`. */
async function liveVersions() {
  const live = {};
  const fromRuns = VERSION_ENDPOINT
    ? {}
    : lastDeployedFromRuns(await listRuns('deploy', 300, 'displayTitle,conclusion,status,databaseId'));
  for (const [s, { host }] of Object.entries(STAGES)) {
    live[s] = VERSION_ENDPOINT && host ? await liveVersion(host) : (fromRuns[s] || { error: 'no successful deploy run yet' });
  }
  return live;
}
async function liveVersion(host) {
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 8000);
    const res = await fetch(`https://${host}/version`, { signal: ctl.signal });
    clearTimeout(t);
    if (!res.ok) return { error: `HTTP ${res.status}` };
    const j = await res.json();
    return { version: j.version, commit: j.commit ? String(j.commit).slice(0, 12) : null, source: `https://${host}/version` };
  } catch (e) {
    return { error: e.name === 'AbortError' ? 'timeout' : (e.cause?.code || e.message) };
  }
}

const semver = (t) => t.slice(1).split('.').map(Number);
function cmpVersion(a, b) {
  const [x, y] = [semver(a), semver(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}
const short = (sha) => (sha ? sha.slice(0, 12) : '?');
const fmtDate = (iso) => (iso ? iso.slice(0, 10) : '');

// Answers are read through one 'line' listener and queued: readline's question() drops
// lines that arrive before it is asked, which is exactly what piped input does.
let rl;
const answers = { lines: [], waiters: [], closed: false };
function prompt(q) {
  if (!rl) {
    rl = readline.createInterface({ input: stdin, output: stdout, terminal: stdin.isTTY });
    rl.on('line', (l) => {
      const w = answers.waiters.shift();
      if (w) w.resolve(l);
      else answers.lines.push(l);
    });
    rl.on('close', () => {
      answers.closed = true;
      for (const w of answers.waiters.splice(0)) w.reject(new Stop('no answer (input closed) — nothing was dispatched'));
    });
  }
  stdout.write(q);
  const echo = (l) => {
    if (!stdin.isTTY) stdout.write(l + '\n'); // piped answers are not echoed; keep transcripts readable
    return l;
  };
  if (answers.lines.length) return Promise.resolve(echo(answers.lines.shift()));
  if (answers.closed) return Promise.reject(new Stop('no answer (input closed) — nothing was dispatched'));
  return new Promise((resolve, reject) => answers.waiters.push({ resolve: (l) => resolve(echo(l)), reject }));
}
async function ask(question, { choices, allowOther, other = 'type another value' }) {
  say();
  say(c.bold(question));
  choices.forEach((ch, i) => say(`  ${c.cyan(String(i + 1).padStart(2))})  ${ch.label}`));
  if (allowOther) say(`  ${c.cyan(String(choices.length + 1).padStart(2))})  ${other}`);
  for (;;) {
    const a = (await prompt('> ')).trim();
    const n = Number(a);
    if (Number.isInteger(n) && n >= 1 && n <= choices.length) return choices[n - 1].value;
    if (allowOther && n === choices.length + 1) return null;
    if (allowOther && a) return a; // typed the value directly
    say(c.dim(`  pick a number 1-${choices.length + (allowOther ? 1 : 0)}`));
  }
}
async function confirm(question, { typed } = {}) {
  if (YES) return true;
  if (typed) {
    const a = (await prompt(`${question} Type ${c.bold(typed)} to continue: `)).trim();
    return a === typed;
  }
  const a = (await prompt(`${question} ${c.dim('(y/N)')} `)).trim().toLowerCase();
  return a === 'y' || a === 'yes';
}

// ---------------------------------------------------------------- GitHub lookups
/** Tag -> commit it points at (annotated tags dereferenced); null if the tag is not on GitHub. */
async function resolveTag(tag) {
  let ref;
  try {
    ref = await gh('api', `repos/${REPO}/git/ref/tags/${tag}`);
  } catch (e) {
    if (/HTTP 404/.test(e.stderr)) return null;
    throw e;
  }
  let sha = ref.object.sha;
  if (ref.object.type === 'tag') sha = (await gh('api', `repos/${REPO}/git/tags/${sha}`)).object.sha;
  return sha;
}
/** 'identical' | 'behind' = the commit is on the branch; 'ahead' | 'diverged' = it is not. */
async function compareToBranch(branch, sha) {
  return (await ghText('api', `repos/${REPO}/compare/${branch}...${sha}`, '--jq', '.status')).trim();
}
const onBranch = (status) => status === 'identical' || status === 'behind';

async function commitInfo(sha) {
  try {
    const j = await gh('api', `repos/${REPO}/git/commits/${sha}`);
    return { date: j.committer?.date, subject: (j.message || '').split('\n')[0] };
  } catch {
    return { date: null, subject: '' };
  }
}

/** Latest build.yml run per tag (the image exists iff that run succeeded). Empty when the
 *  repo has no image pipeline: the deploy workflow builds, so every tag is deployable. */
async function buildRuns() {
  if (!IMAGE_PIPELINE) return new Map();
  const runs = await listRuns('build', 200, 'headBranch,status,conclusion,databaseId,url,createdAt');
  const byTag = new Map();
  for (const r of runs) if (TAG_RE.test(r.headBranch) && !byTag.has(r.headBranch)) byTag.set(r.headBranch, r);
  return byTag;
}
const imageState = (r) => {
  if (!IMAGE_PIPELINE) return 'ready';
  if (!r) return 'missing';
  if (r.status !== 'completed') return 'building';
  return r.conclusion === 'success' ? 'ready' : 'failed';
};

/** Release tags (vX.Y.Z), newest first, each with its commit. */
async function releaseTags() {
  const tags = [];
  for (let page = 1; page <= 3 && tags.length < 60; page++) {
    const batch = await gh('api', `repos/${REPO}/tags?per_page=100&page=${page}`,
      '--jq', '[.[] | select(.name | test("^v[0-9]+\\\\.[0-9]+\\\\.[0-9]+$")) | {name, sha: .commit.sha}]');
    if (!batch?.length) break;
    tags.push(...batch);
    if (batch.length < 100) break;
  }
  return tags.sort((a, b) => cmpVersion(b.name, a.name));
}

async function activeDeploys() {
  const runs = await listRuns('deploy', 50, 'status,displayTitle,url,databaseId,createdAt');
  return runs.filter((r) => ['in_progress', 'queued', 'waiting', 'pending', 'requested'].includes(r.status));
}

async function openReleasePR() {
  const prs = await gh('pr', 'list', '-R', REPO, '-B', 'main', '-H', 'dev', '--state', 'open', '--json', 'number,url');
  return prs[0] || null;
}

// ---------------------------------------------------------------- the flow
async function main() {
  say(c.bold(`Deploy ${REPO.split('/')[1]}`) + (DRY ? c.yellow('  (dry run: nothing will be dispatched)') : ''));

  // Preflight: logged in, can dispatch.
  try {
    await ghText('auth', 'status', '--hostname', 'github.com');
  } catch {
    die("gh is installed but not logged in. Run 'gh auth login' (choose GitHub.com, HTTPS) and try again.");
  }
  const perms = await gh('api', `repos/${REPO}`, '--jq', '.permissions').catch((e) => {
    if (/HTTP 404/.test(e.stderr)) die(`your GitHub account cannot see ${REPO}. Ask for access to the depick-official org.`);
    if (/could not resolve|dial tcp|connection|TLS/i.test(e.stderr)) die(`cannot reach GitHub (${e.stderr.trim().split('\n')[0]}). Check your network and try again.`);
    throw e;
  });
  if (!perms?.push) die(`your GitHub account can read ${REPO} but cannot start workflows (write access needed). Ask an org admin.`);

  // What runs where right now — shown in the stage menu and used for the summary.
  const live = await liveVersions();
  const liveLabel = (s) => (live[s].version ? live[s].version : c.dim(`unknown (${live[s].error})`));

  // 1. Stage
  let stage = positional[0];
  if (stage && !STAGES[stage]) die(`'${stage}' is not a stage. Use ${STAGE_NAMES.join(', ')}.`);
  if (!stage) {
    stage = await ask('Which stage?', {
      choices: Object.entries(STAGES).map(([s, v]) => ({
        value: s,
        label: `${c.bold(s.padEnd(5))} runs ${liveLabel(s).padEnd(10)} ${c.dim(v.note)}`,
      })),
    });
  }
  const { branch, host } = STAGES[stage];

  // Another deploy running? The workflow queues per stage, but a surprise queue is worse
  // than a clear message.
  const active = await activeDeploys();
  if (active.length) {
    warn(`a deploy is already ${active[0].status}: "${active[0].displayTitle}"  ${active[0].url}`);
    say('  Same stage → yours would queue behind it. Different stage → they run side by side.');
    if (!(await confirm('Start another one anyway?'))) {
      throw new Stop('waiting is the safe choice — nothing was dispatched');
    }
  }

  // 2. Version
  let tag = positional[1];
  if (tag && !TAG_RE.test(tag)) die(`'${tag}' is not a vX.Y.Z tag (example: v7.0.2).`);
  const builds = await buildRuns();

  if (!tag) {
    say(c.dim(`\nlooking up release tags on ${branch}…`));
    const all = await releaseTags();
    const top = all.slice(0, CANDIDATES);
    const enriched = await Promise.all(top.map(async (t) => ({
      ...t,
      status: await compareToBranch(branch, t.sha),
      ...(await commitInfo(t.sha)),
      image: imageState(builds.get(t.name)),
    })));
    const deployable = enriched.filter((t) => onBranch(t.status) && t.image === 'ready');
    const notBuilt = enriched.filter((t) => onBranch(t.status) && t.image !== 'ready');

    if (!deployable.length) {
      say();
      if (stage === 'prod') {
        // Tags are never created on main. prod gets a tag by releasing dev into main.
        say(IMAGE_PIPELINE
          ? `No tag on main has a built image, so there is nothing prod can deploy yet.`
          : `No release tag is on main yet, so there is nothing prod can deploy.`);
        say(`prod only takes tags on main, and tags are only ever created on dev. Ways forward:`);
        say(c.bold(`  a) release what uat runs`) + ` — merge dev into main through a PR; the tag then counts as on main.`);
        const uatVerified = TAG_RE.test(live.uat?.version || '');
        await explainReleasePR(uatVerified ? live.uat.version : all[0]?.name, { indent: '     ', verified: uatVerified });
        if (notBuilt.length) {
          say(c.bold(`  b) rebuild a tag already on main`) + ` (same code as today, just through the pipeline):`);
          say(c.cyan(`     gh workflow run build.yml -R ${REPO} --ref main -f ref=${notBuilt[0].name}`));
        }
        throw new Stop('nothing to deploy yet');
      }
      if (!all.length) {
        say(`There are no release tags yet. Create the first one from ${branch}:`);
      } else if (notBuilt.length) {
        say(`Tags on ${branch} exist but none has a built image (${notBuilt.map((t) => t.name).join(', ')}).`);
        say(`Tags created before the pipeline existed were never built. Build one by hand:`);
        say(c.cyan(`    gh workflow run build.yml -R ${REPO} --ref ${branch} -f ref=${notBuilt[0].name}`));
        say(`or create a new tag, which builds automatically:`);
      } else {
        say(`None of the latest ${top.length} release tags is on ${branch}. Create one from ${branch}:`);
      }
      const next = all.length ? bump(all[0].name) : 'v1.0.0';
      say(c.cyan(`    git checkout ${branch} && git pull && git tag ${next} && git push origin ${next}`));
      say(IMAGE_PIPELINE
        ? `build.yml builds the image in about 5 minutes; then run npm run deploy again.`
        : `then run npm run deploy again; the deploy workflow builds the tag.`);
      throw new Stop('nothing to deploy yet');
    }

    const running = new Set(Object.values(live).map((l) => l.version).filter(Boolean));
    const chosen = await ask(`Which version? ${c.dim(`(release tags on ${branch}${IMAGE_PIPELINE ? ' with a built image' : ''}, newest first)`)}`, {
      choices: deployable.map((t) => ({
        value: t.name,
        label: `${c.bold(t.name.padEnd(9))} ${c.dim(short(t.sha))}  ${fmtDate(t.date)}  ${t.subject.slice(0, 48)}`
          + (live[stage].version === t.name ? c.green('   ← running on ' + stage) : running.has(t.name) ? c.dim(`   (running on ${Object.keys(live).filter((s) => live[s].version === t.name).join(', ')})`) : ''),
      })),
      allowOther: true,
      other: 'type another tag',
    });
    tag = chosen || (await prompt('tag (vX.Y.Z): ')).trim();
    if (!TAG_RE.test(tag)) die(`'${tag}' is not a vX.Y.Z tag.`);
  }

  // 3. Check the chosen tag: exists, on the branch, built.
  const sha = await resolveTag(tag);
  if (!sha) {
    say(`\n${c.bold(tag)} is not on GitHub.`);
    const builds_ = IMAGE_PIPELINE ? ' (this also builds the image)' : '';
    if (await existsLocally(tag)) {
      say(`It exists in your local clone. Push it${builds_}:`);
      say(c.cyan(`    git push origin ${tag}`));
    } else {
      say(`Create it from ${branch}${builds_}:`);
      say(c.cyan(`    git checkout ${branch} && git pull && git tag ${tag} && git push origin ${tag}`));
    }
    throw new Stop('nothing was dispatched');
  }
  const status = await compareToBranch(branch, sha);
  if (!onBranch(status)) {
    say(`\n${c.bold(tag)} (${short(sha)}) is not on ${c.bold(branch)} (compare status: ${status}).`);
    if (stage === 'prod') {
      const onDev = onBranch(await compareToBranch('dev', sha));
      if (!onDev) {
        say('It is not on dev either — only tags on dev can be released. Check where it was created.');
        throw new Stop('nothing was dispatched');
      }
      say('prod only deploys tags on main. Releasing = merging dev into main through a PR;');
      say('the same tag then counts as on main, no new tag or build needed.');
      await explainReleasePR(tag, { offer: true, verified: live.uat?.version === tag });
      throw new Stop('merge the release PR first, then run npm run deploy again');
    }
    say(`dev and uat only deploy tags on dev. Merge the work into dev and tag there.`);
    throw new Stop('nothing was dispatched');
  }

  const build = builds.get(tag);
  let img = imageState(build);
  if (IMAGE_PIPELINE && img !== 'ready') {
    say();
    if (img === 'building') {
      warn(`the image for ${tag} is still being built: ${build.url}`);
      if (await confirm('Wait for it to finish?')) {
        await watchRun(build.databaseId);
        img = 'ready';
      } else throw new Stop('run npm run deploy again when the build is green');
    } else {
      warn(img === 'failed'
        ? `the last build of ${tag} failed: ${build.url}`
        : `no image for ${tag}: build.yml never ran for it (tag created before the pipeline, or pushed while Actions was down).`);
      if (await confirm(`Start build.yml for ${tag} now (about 5 minutes) and wait?`)) {
        // --ref <stage branch>: the workflow file comes from the branch (a tag older than
        // build.yml has none); the `ref` input is what gets checked out and built.
        if (DRY) {
          say(c.dim(`  (dry run) gh workflow run build.yml -R ${REPO} --ref ${branch} -f ref=${tag}`));
        } else {
          const beforeBuilds = new Set((await listRuns('build', 50, 'databaseId')).map((r) => r.databaseId));
          await ghText('workflow', 'run', 'build.yml', '-R', REPO, '--ref', branch, '-f', `ref=${tag}`);
          const id = await findNewRun('build', beforeBuilds, 'build');
          await watchRun(id);
        }
        img = 'ready';
      } else {
        say(c.cyan(`    gh workflow run build.yml -R ${REPO} --ref ${branch} -f ref=${tag}`));
        throw new Stop('build the image first, then run npm run deploy again');
      }
    }
  }

  // 4. Summary and confirmation.
  const info = await commitInfo(sha);
  const cur = live[stage];
  const direction = !cur.version ? c.dim('(current version unknown)')
    : cur.version === tag ? c.yellow('same version — redeploy (picks up Infisical config changes)')
    : !TAG_RE.test(cur.version) ? c.dim('(current version is not a release tag)')
    : cmpVersion(tag, cur.version) < 0 ? c.yellow('ROLLBACK to an older version') : c.green('upgrade');
  say();
  say(c.bold('Summary'));
  say(`  stage    ${c.bold(stage)}  ${host ? `(${host})` : c.dim(`(branch ${branch}; versions read from deploy runs)`)}`);
  say(`  version  ${c.bold(tag)}  ${c.dim(short(sha))}  ${fmtDate(info.date)}  ${info.subject.slice(0, 60)}`);
  say(`  change   ${liveLabel(stage)} → ${tag}   ${direction}`);
  if (STAGES[stage].live && HAS_UAT) {
    if (live.uat.version === tag) ok(`uat runs ${tag} right now — verified`);
    else {
      warn(`uat runs ${liveLabel('uat')}, not ${tag}. This tag was NOT verified on uat.`);
      if (YES && !PROD_UNVERIFIED_OK) die(`refusing an unverified ${stage} deploy with --yes. Deploy it to uat first, or add --i-know-it-is-not-on-uat.`);
    }
  }
  if (STAGES[stage].live) say(c.dim(`  ${stage} has real users${IMAGE_PIPELINE ? ': a full database dump is taken first; they see about a minute of downtime' : ''}.`));
  if (DRY) {
    say();
    ok(`all checks passed. Without --dry-run this would run:`);
    say(c.cyan(`    gh workflow run deploy.yml -R ${REPO} --ref ${branch} -f stage=${stage} -f tag=${tag}`));
    return;
  }
  say();
  const go = STAGES[stage].live
    ? await confirm(`Deploy ${tag} to ${stage.toUpperCase()} (live users)?`, { typed: stage })
    : await confirm(`Deploy ${tag} to ${stage}?`);
  if (!go) throw new Stop('cancelled — nothing was dispatched');

  // 5. Dispatch and follow.
  const before = new Set((await listRuns('deploy', 50, 'databaseId')).map((r) => r.databaseId));
  // --ref <stage branch>: the workflow file is taken from the branch the tag must sit on,
  // so a deploy to uat/dev works before the release PR has brought `main` up to date.
  await ghText('workflow', 'run', 'deploy.yml', '-R', REPO, '--ref', branch, '-f', `stage=${stage}`, '-f', `tag=${tag}`);
  ok('deploy workflow started');
  const id = await findNewRun('deploy', before, `deploy ${tag} to ${stage}`);
  const url = `https://github.com/${REPO}/actions/runs/${id}`;
  say(`  ${url}`);
  if (!WATCH) {
    say(c.dim(`  follow it with: gh run watch ${id} -R ${REPO}`));
    return;
  }
  say(c.dim('  following… (Ctrl+C only stops watching; the deploy continues on GitHub)\n'));
  const okRun = await watchRun(id, { tolerate: true });
  say();
  if (okRun && !(VERSION_ENDPOINT && host)) {
    ok(`${stage} now runs ${c.bold(tag)}  (the workflow verified it${host ? `; https://${host}/` : ''})`);
  } else if (okRun) {
    const after = await liveVersion(host);
    if (after.version === tag) ok(`${stage} now runs ${c.bold(tag)}  (https://${host}/version)`);
    else warn(`workflow green but https://${host}/version says ${after.version || after.error} — check the run: ${url}`);
  } else {
    console.error(c.red(`✗ deploy failed — ${url}`));
    say(c.dim('  last lines of the failed step:'));
    try {
      const log = await ghText('run', 'view', String(id), '-R', REPO, '--log-failed');
      const lines = log.split('\n').map((l) => l.replace(/^[^\t]*\t[^\t]*\t/, '')).filter((l) => l.trim());
      for (const l of lines.slice(-40)) say('  ' + l);
      if (lines.some((l) => /rolled back|rollback/i.test(l))) warn('the server rolled back to the previous image (see above).');
    } catch { /* the hint above is enough */ }
    say(c.dim('\n  Where to look next: docs/DEPLOY.md → "Where to look when something fails"'));
    process.exitCode = 1;
  }
}

function bump(tag) {
  const [a, b, p] = semver(tag);
  return `v${a}.${b}.${p + 1}`;
}

async function existsLocally(tag) {
  try {
    const { stdout: out } = await run('git', ['tag', '-l', tag], { encoding: 'utf8', windowsHide: true });
    return out.trim() === tag;
  } catch {
    return false;
  }
}

async function explainReleasePR(tag, { offer = false, indent = '', verified = false } = {}) {
  const pr = await openReleasePR();
  if (pr) {
    say(`${indent}A release PR dev → main is already open: ${c.cyan(pr.url)}`);
    say(`${indent}Merge it (merging into main is the approval step), then run npm run deploy again.`);
    return;
  }
  const title = tag ? `release: ${tag}` : 'release: dev to main';
  const body = tag
    ? `Promote ${tag} (${verified ? 'verified on uat' : 'not yet verified on uat'}) to prod.`
    : 'Promote dev to prod.';
  const cmd = `gh pr create -R ${REPO} -B main -H dev -t "${title}" -b "${body}"`;
  if (offer && !YES && !DRY && (await confirm('Open the release PR (dev → main) now?'))) {
    const out = await ghText('pr', 'create', '-R', REPO, '-B', 'main', '-H', 'dev', '-t', title, '-b', body);
    say(`  ${out.trim()}`);
    say('Review and merge it on GitHub, then run npm run deploy again.');
  } else {
    say(`${indent}Open the release PR with:`);
    say(c.cyan(`${indent}    ${cmd}`));
    say(`${indent}merge it, then run npm run deploy again. Do not push to main directly.`);
  }
}

/** The run OUR dispatch created: new since `before`, workflow_dispatch, and named `title`
 *  (deploy.yml's run-name, or the workflow name for build.yml) — a colleague's run of
 *  another stage in the same seconds is not ours. GitHub registers it a few seconds later. */
async function findNewRun(workflow, before, title) {
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    const runs = await listRuns(workflow, 50, 'databaseId,event,displayTitle');
    const id = pickFreshRun(runs, before, title);
    if (id) return id;
  }
  die(`the workflow was started but its run did not show up in a minute. Look at https://github.com/${REPO}/actions`);
}

/** Streams `gh run watch`; resolves true on success, false on failure. */
function watchRun(id, { tolerate = false } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn('gh', ['run', 'watch', String(id), '-R', REPO, '--exit-status', '--interval', '5'], { stdio: 'inherit', windowsHide: true });
    p.on('exit', (code) => {
      if (code === 0) resolve(true);
      else if (tolerate) resolve(false);
      else reject(new Stop(`run ${id} did not succeed: https://github.com/${REPO}/actions/runs/${id}`));
    });
    p.on('error', reject);
  });
}

main()
  .catch((e) => {
    if (e instanceof Stop) {
      say(c.dim(`\n${e.message}`));
      process.exitCode = process.exitCode || 1;
      return;
    }
    const detail = e.stderr ? e.stderr.trim().split('\n')[0] : e.message;
    die(`${detail}\n  (unexpected — the GitHub CLI call failed; rerun, or deploy from the Actions tab: https://github.com/${REPO}/actions/workflows/deploy.yml)`);
  })
  .finally(() => rl?.close());
