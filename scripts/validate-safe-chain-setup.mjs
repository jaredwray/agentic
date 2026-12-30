#!/usr/bin/env node
// Validates the defense-in-depth Safe Chain cloud-bootstrap templates and script, and the
// invariants its reference, rules files, and audit scripts must keep.
// Zero dependencies. Does not download or install Safe Chain.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SKILL = join(ROOT, 'skills/security/defense-in-depth');
const SCRIPT = join(SKILL, 'scripts/setup-cloud-environment.sh');
const SHIM = join(SKILL, 'scripts/safe-chain-shim.sh');
const DEVCONTAINER = join(SKILL, 'templates/.devcontainer/devcontainer.json');
const ENVIRONMENT = join(SKILL, 'templates/.cursor/environment.json');
const CLAUDE_SETTINGS = join(SKILL, 'templates/.claude/settings.json');
const CLAUDE_HOOK_SCRIPT = join(SKILL, 'templates/.claude/hooks/session-start.sh');
const AGENTS = join(SKILL, 'templates/AGENTS.md');
const REFERENCE = join(SKILL, 'reference.md');
const ECOSYSTEMS = join(SKILL, 'ecosystems');
const BOOTSTRAP = 'bash ./scripts/setup-cloud-environment.sh';
const CLAUDE_HOOK = 'bash "$CLAUDE_PROJECT_DIR"/.claude/hooks/session-start.sh';
const SHIM_PATH_EXPORT = 'export PATH="$HOME/.safe-chain/shims:$HOME/.safe-chain/bin:$PATH"';
const GITHUB_CLI_FEATURE = 'ghcr.io/devcontainers/features/github-cli:1';
const DOCKER_IN_DOCKER_FEATURE = 'ghcr.io/devcontainers/features/docker-in-docker:4';
const IMAGE_PIN_RE =
  /^mcr\.microsoft\.com\/devcontainers\/javascript-node:\d+\.\d+\.\d+-[^:@]+@sha256:[a-f0-9]{64}$/;
const PNPM_PIN = 'pnpm@11.3.0+sha512.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

const errors = [];
const err = (msg) => errors.push(msg);

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    err(`${path}: ${e.message}`);
    return null;
  }
}

const devcontainer = readJson(DEVCONTAINER);
if (devcontainer) {
  if (!IMAGE_PIN_RE.test(devcontainer.image)) {
    err(
      'devcontainer.json image must be a versioned mcr.microsoft.com/devcontainers/javascript-node tag pinned by sha256 digest',
    );
  }
  if (/:latest(?:@|$)/.test(devcontainer.image)) {
    err('devcontainer.json must not use the latest tag');
  }
  if (devcontainer.dockerFile || devcontainer.dockerfile || devcontainer.build) {
    err('devcontainer.json must not define a Dockerfile or build');
  }
  if (devcontainer.postCreateCommand !== BOOTSTRAP) {
    err(`devcontainer.json postCreateCommand must be ${BOOTSTRAP}`);
  }
  if (/bash\s+-i|nvm\.sh|source ~\/\.bashrc/.test(String(devcontainer.postCreateCommand))) {
    err('devcontainer.json must not source nvm or bashrc; the bootstrap script handles that');
  }
  const features = devcontainer.features ?? {};
  if (!Object.hasOwn(features, GITHUB_CLI_FEATURE)) {
    err(`devcontainer.json must install ${GITHUB_CLI_FEATURE}`);
  }
  if (!Object.hasOwn(features, DOCKER_IN_DOCKER_FEATURE)) {
    err(`devcontainer.json must install ${DOCKER_IN_DOCKER_FEATURE}`);
  } else if (features[DOCKER_IN_DOCKER_FEATURE]?.moby !== false) {
    err('devcontainer.json docker-in-docker must set moby: false (Trixie has no Moby packages)');
  }
}

const environment = readJson(ENVIRONMENT);
if (environment) {
  if (environment.install !== BOOTSTRAP) {
    err(`environment.json install must be ${BOOTSTRAP}`);
  }
  if (environment.build !== undefined) {
    err('environment.json must not define build');
  }
}

const claudeSettings = readJson(CLAUDE_SETTINGS);
if (claudeSettings) {
  const groups = claudeSettings.hooks?.SessionStart ?? [];
  const hooks = groups.flatMap((group) => group.hooks ?? []);
  if (hooks.length !== 1 || hooks[0].type !== 'command' || hooks[0].command !== CLAUDE_HOOK) {
    err(`.claude/settings.json must have one SessionStart command hook: ${CLAUDE_HOOK}`);
  }
  if (hooks[0]?.timeout !== 600) {
    err('.claude/settings.json SessionStart hook must set timeout 600; the 60s default kills a cold Safe Chain install');
  }
  if (groups.some((group) => group.matcher !== undefined)) {
    err('.claude/settings.json SessionStart hook must not set a matcher; /clear, compaction, and forks need the shims too');
  }
  if (hooks.some((hook) => hook.async)) {
    err('.claude/settings.json SessionStart hook must not be async; the shims must exist before Claude runs a command');
  }
}

const claudeHookScript = existsSync(CLAUDE_HOOK_SCRIPT) ? readFileSync(CLAUDE_HOOK_SCRIPT, 'utf8') : '';
if (!claudeHookScript) {
  err('templates/.claude/hooks/session-start.sh is missing');
} else {
  if (!/CLAUDE_CODE_REMOTE/.test(claudeHookScript) || !/!= "true"/.test(claudeHookScript)) {
    err('session-start.sh must exit unless CLAUDE_CODE_REMOTE=true');
  }
  if (!/cd "\$CLAUDE_PROJECT_DIR"/.test(claudeHookScript)) {
    err('session-start.sh must cd to CLAUDE_PROJECT_DIR');
  }
  if (!/setup-cloud-environment\.sh >&2/.test(claudeHookScript)) {
    err('session-start.sh must send the bootstrap stdout to stderr; hook stdout becomes session context');
  }
  const hookCode = claudeHookScript.replace(/^#.*$/gm, '');
  if (/CLAUDE_ENV_FILE/.test(hookCode)) {
    err('session-start.sh must not write CLAUDE_ENV_FILE; setup-cloud-environment.sh does that before it can fail');
  }
  const hookSyntax = spawnSync('bash', ['-n', CLAUDE_HOOK_SCRIPT], { encoding: 'utf8' });
  if (hookSyntax.status !== 0) {
    err(`session-start.sh failed bash -n: ${hookSyntax.stderr || hookSyntax.stdout}`);
  }
}

const agents = readFileSync(AGENTS, 'utf8');
if (!/Safe Chain/i.test(agents) || !/never bypass/i.test(agents)) {
  err('templates/AGENTS.md must tell agents never to bypass Safe Chain');
}

const reference = readFileSync(REFERENCE, 'utf8');
const scaffoldIdx = reference.indexOf('### DEFENSE_IN_DEPTH.md scaffold');
if (scaffoldIdx === -1) {
  err('reference.md missing DEFENSE_IN_DEPTH.md scaffold');
} else {
  const fence = reference.slice(scaffoldIdx).match(/```md\n([\s\S]*?)```/);
  if (!fence) {
    err('reference.md scaffold missing md fence');
  } else {
    const sections = fence[1].split(/^## /m).filter(Boolean);
    const last = sections.at(-1) ?? '';
    if (!last.startsWith('7. Repository lockdown')) {
      err(`catalog last section must be "## 7. Repository lockdown", got "## ${last.split('\n')[0]}"`);
    }
    if (!last.includes('lockdown-repo.sh')) {
      err('catalog last section must mention lockdown-repo.sh');
    }
    if (!/never committed/.test(last) || !/repo admin/.test(last)) {
      err('catalog last section must say a repo admin applies lockdown-repo.sh and never commits it');
    }
    const lastItem = [...last.matchAll(/^- \[ \] .+$/gm)].at(-1)?.[0] ?? '';
    if (!lastItem.includes('lockdown-repo.sh')) {
      err(`catalog last item must be lockdown-repo.sh, got "${lastItem}"`);
    }
    if (!last.includes('Dependabot disabled')) {
      err('catalog last section must require Dependabot disabled');
    }
    const cloud = sections.find((s) => s.startsWith('2. CODEOWNERS')) ?? '';
    for (const dir of ['/.vscode/', '/.claude/', '/.codex/']) {
      if (!cloud.includes(dir)) err(`catalog § 2 CODEOWNERS must cover ${dir}`);
    }
    if (!/Claude Code on the web bootstrap/.test(cloud)) {
      err('catalog § 2 Safe Chain item must cover Claude Code on the web');
    }
    if (!/\.claude\/hooks\/session-start\.sh/.test(cloud) || !/600s timeout/.test(cloud)) {
      err('catalog § 2 Safe Chain item must name the session-start hook and its 600s timeout');
    }
    if (!/\.gitignore/.test(cloud) || !/\.claude\/hooks\//.test(cloud)) {
      err('catalog § 2 Safe Chain item must require .gitignore to keep the Claude hook tracked');
    }
    if (!/Codex cloud environments use Manual setup.*\(manual\)$/m.test(cloud)) {
      err('catalog § 2 must have a (manual) Codex cloud Manual setup item');
    }
    if (!/allow `malware-list\.aikido\.dev`.*\(manual\)$/m.test(cloud)) {
      err('catalog § 2 must have a (manual) Claude Code malware-list.aikido.dev network item');
    }
    if (!/pinned by digest/.test(cloud)) {
      err('catalog § 2 must require Dev Container image digest pinning');
    }
    const actions = sections.find((s) => s.startsWith('4. GitHub Actions')) ?? '';
    if (!/no spaces/.test(actions) || !/kebab-case/.test(actions)) {
      err('catalog § 4 must require kebab-case workflow/job names with no spaces');
    }
    if (/Dependabot alerts enabled|Dependabot rule: auto-dismiss/.test(last)) {
      err('catalog last section must not require Dependabot alerts');
    }
    for (const section of sections.slice(0, -1)) {
      if (section.includes('lockdown-repo.sh')) {
        err(`catalog section before last mentions lockdown-repo.sh: ${section.split('\n')[0]}`);
      }
    }
    // § 3 and § 5 are assembled from the rules files, so the scaffold must leave room for them.
    const dependencies = sections.find((s) => s.startsWith('3. Dependencies')) ?? '';
    if (!dependencies.includes('<the § 3 block of each ecosystem present>')) {
      err('catalog § 3 must take the § 3 block of each ecosystem present');
    }
    const publishing = sections.find((s) => s.startsWith('5. Publishing')) ?? '';
    if (!publishing.includes('<the § 5 block of each ecosystem that publishes>')) {
      err('catalog § 5 must take the § 5 block of each ecosystem that publishes');
    }
    if (!/environment `release` requires a reviewer.*\(manual\)$/m.test(publishing)) {
      err('catalog § 5 must have a (manual) reviewer-gated release environment item');
    }
  }
}

// Each rules file's Catalog section supplies the § 3 block (and § 5 block when it has a registry).
// A block is an md fence that opens with a `### ` heading and holds only checklist items.
const rules = new Map(
  readdirSync(ECOSYSTEMS)
    .filter((name) => name.endsWith('.md'))
    .map((name) => [name, readFileSync(join(ECOSYSTEMS, name), 'utf8')]),
);
const REGISTRY_BLOCKS = { 'node.md': 'npm', 'rust.md': 'crates.io', 'dotnet.md': 'NuGet', 'python.md': 'PyPI' };
for (const [name, text] of rules) {
  const catalog = text.split(/^## Catalog$/m)[1]?.split(/^## /m)[0] ?? '';
  const blocks = [...catalog.matchAll(/```md\n([\s\S]*?)```/g)].map((m) => m[1].trim().split('\n'));
  if (blocks.length === 0) err(`ecosystems/${name}: Catalog has no md block`);
  for (const [heading, ...items] of blocks) {
    if (!/^### \S/.test(heading ?? '')) {
      err(`ecosystems/${name}: a Catalog block must open with a "### " heading, got "${heading}"`);
    }
    if (items.length === 0 || items.some((line) => !line.startsWith('- [ ] '))) {
      err(`ecosystems/${name}: Catalog block "${heading}" must hold only "- [ ] " items`);
    }
    if (items.some((line) => line.includes('lockdown-repo.sh'))) {
      err(`ecosystems/${name}: Catalog block "${heading}" must not mention lockdown-repo.sh`);
    }
  }
  const registry = REGISTRY_BLOCKS[name];
  const headings = blocks.map(([heading]) => heading);
  if (registry && !headings.includes(`### ${registry}`)) {
    err(`ecosystems/${name}: Catalog must have a "### ${registry}" § 5 block`);
  }
  // A job that can mint a registry credential must sit behind the Aikido gate: it needs the gate
  // itself or a job in the same file that does.
  for (const [, yaml] of text.matchAll(/```ya?ml\n([\s\S]*?)```/g)) {
    const jobs = [...yaml.matchAll(/^ {2}([a-z][a-z0-9-]*):\n((?: {4}.*\n| *\n)*)/gm)].map(([, id, body]) => ({
      id,
      needs: body.match(/^ {4}needs: \[([^\]]*)\]/m)?.[1].split(',').map((n) => n.trim()) ?? [],
      publishes: /id-token: write/.test(body),
      environment: body.match(/^ {4}environment: (\S+)/m)?.[1],
    }));
    const gated = (job, seen = new Set()) =>
      job.needs.includes('aikido-gate') ||
      job.needs.some((n) => {
        const parent = jobs.find((j) => j.id === n);
        return parent && !seen.has(n) && gated(parent, seen.add(n));
      });
    for (const job of jobs.filter((j) => j.publishes)) {
      if (!gated(job)) err(`ecosystems/${name}: publish job "${job.id}" must sit behind aikido-gate`);
      // npm stages, so its human gate is on the registry; every other registry publishes at once.
      if (name !== 'node.md' && job.environment !== 'release') {
        err(`ecosystems/${name}: publish job "${job.id}" must run in the release environment`);
      }
    }
  }
}
const nodeRules = rules.get('node.md') ?? '';
// The release jobs above only name the gate; the job itself is in the reference skeleton.
const gateJob = reference.split(/^ {2}aikido-gate:$/m)[1]?.split('```')[0] ?? '';
for (const needle of ['scan-release', '--fail-on-sast-scan', '--fail-on-iac-scan', '--fail-on-secrets-scan']) {
  if (!gateJob.includes(needle)) err(`reference.md release.yaml skeleton: aikido-gate must run ${needle}`);
}

const skillMd = readFileSync(join(SKILL, 'SKILL.md'), 'utf8');
if (!/always last/.test(skillMd) || !/lockdown-repo\.sh/.test(skillMd)) {
  err('SKILL.md must say lockdown-repo.sh apply is always last');
}
if (!/never (?:checked|copy|commit)/i.test(skillMd) || !/lockdown-repo\.sh/.test(skillMd)) {
  err('SKILL.md must say lockdown-repo.sh is never checked into a repo');
}
if (!/admin runs (?:apply|it) last/i.test(skillMd)) {
  err('SKILL.md must say a repo admin runs lockdown-repo.sh last');
}
if (!/\(manual\).*last/is.test(skillMd)) {
  err('SKILL.md must say all (manual) tasks are last with lockdown');
}
if (/do not block/i.test(skillMd)) {
  err('SKILL.md must not say (manual) items do not block lockdown');
}
if (!/defense-devcontainer-pin/.test(skillMd) || !/digest-pinned Dev Container/.test(skillMd)) {
  err('SKILL.md must include the Dev Container digest-pin item');
}
const codeowners = readFileSync(join(ROOT, '.github/CODEOWNERS'), 'utf8');
for (const dir of ['/.vscode/', '/.claude/', '/.codex/']) {
  if (!reference.includes(`${dir} {{OWNERS}}`)) err(`CODEOWNERS template must cover ${dir}`);
  if (!codeowners.includes(dir)) err(`.github/CODEOWNERS must cover ${dir}`);
}
const priority = skillMd.split('## Item priority')[1]?.split(/^## /m)[0] ?? '';
const lastPriority = [...priority.matchAll(/^\d+\. \*\*§ \d+[^*]*\*\*/gm)].at(-1)?.[0] ?? '';
if (!/§ 7 Repository lockdown/.test(lastPriority)) {
  err(`SKILL.md Item priority last item must be § 7 Repository lockdown, got "${lastPriority}"`);
}
if (/do not block/i.test(reference)) {
  err('reference.md must not say (manual) items do not block lockdown');
}
if (!/Never copy or commit/.test(reference) || !/admin runs it last/.test(reference)) {
  err('reference.md must say lockdown-repo.sh is never committed and a repo admin runs it last');
}

if (!reference.includes(BOOTSTRAP)) {
  err(`reference.md must invoke the bootstrap with ${BOOTSTRAP}`);
}
if (!reference.includes('CLAUDE_CODE_REMOTE') || !reference.includes('CLAUDE_ENV_FILE')) {
  err('reference.md must gate the Claude Code hook on CLAUDE_CODE_REMOTE and persist shims via CLAUDE_ENV_FILE');
}
if (!reference.includes(CLAUDE_HOOK) || !reference.includes('"timeout": 600')) {
  err('reference.md must document the session-start.sh hook command and timeout 600');
}
if (!reference.includes('>&2') || !reference.includes('.claude/*') || !reference.includes('!.claude/hooks/')) {
  err('reference.md must send hook stdout to stderr and un-ignore .claude/settings.json and .claude/hooks/');
}
if (!reference.includes('must not append `PATH` itself after the bootstrap')) {
  err('reference.md must keep CLAUDE_ENV_FILE writes in setup-cloud-environment.sh, before a failed bootstrap');
}
if (!reference.includes('`@AGENTS.md`')) {
  err('reference.md must have CLAUDE.md import @AGENTS.md so Claude Code reads the Safe Chain section');
}
if (!/choose \*\*Manual\*\* setup/.test(reference)) {
  err('reference.md must tell Codex cloud environments to use Manual setup, not Automatic');
}
if (!reference.includes('--install-directory') || !reference.includes('~/.safe-chain/bin')) {
  err('reference.md must document Corepack --install-directory into ~/.safe-chain/bin');
}
if (!reference.includes('.nvmrc') || !reference.includes('from `/`')) {
  err('reference.md must document running the installer from / so .nvmrc cannot break NVM');
}
if (!/"moby": false/.test(reference)) {
  err('reference.md must set docker-in-docker moby: false');
}
if (/bash\s+-i/.test(reference) && !/do not wrap/.test(reference)) {
  err('reference.md must not recommend bash -i for postCreateCommand');
}
if (!reference.includes(GITHUB_CLI_FEATURE)) {
  err(`reference.md must mention ${GITHUB_CLI_FEATURE}`);
}
if (!reference.includes(DOCKER_IN_DOCKER_FEATURE)) {
  err(`reference.md must mention ${DOCKER_IN_DOCKER_FEATURE}`);
}
if (!/@sha256:/.test(reference) || !/7-day age gate/.test(reference)) {
  err('reference.md must pin Dev Container images by digest under a 7-day age gate');
}
if (/javascript-node:latest/.test(reference)) {
  err('reference.md must not recommend javascript-node:latest');
}

const dependencySkill = readFileSync(join(ROOT, 'skills/dependency-management/SKILL.md'), 'utf8');
const dependencyContainers = readFileSync(join(ROOT, 'skills/dependency-management/containers.md'), 'utf8');
if (!/chore\/devcontainer-images/.test(dependencySkill) || !/7-day age gate/.test(dependencySkill)) {
  err('dependency-management must refresh Dev Container image pins under a 7-day age gate');
}
if (!/devcontainer\.json/.test(dependencyContainers) || !/7-day age gate/.test(dependencyContainers) || !/@sha256:/.test(dependencyContainers)) {
  err('dependency-management containers.md must pin Dev Container images by digest under a 7-day age gate');
}
if (!reference.includes(SHIM_PATH_EXPORT)) {
  err('reference.md merge guidance must export Safe Chain shims onto PATH for follow-on commands');
}
if (/`\.\/scripts\/setup-cloud-environment\.sh\s*&&/.test(reference)) {
  err('reference.md must not chain the bootstrap without putting shims on PATH');
}

const script = readFileSync(SCRIPT, 'utf8');
for (const needle of [
  'SAFE_CHAIN_VERSION=',
  'SAFE_CHAIN_INSTALLER_SHA256=',
  'sha256sum -c',
  '--ci',
  'pnpm safe-chain-verify',
  'pnpm install --frozen-lockfile',
  'pnpm-lock.yaml',
  'uv sync --locked',
  'poetry sync',
  '--install-directory',
  'cd /',
  'CLAUDE_ENV_FILE',
]) {
  if (!script.includes(needle)) err(`setup-cloud-environment.sh missing ${needle}`);
}
if (!/^export SAFE_CHAIN_VERSION=/m.test(script)) {
  err('setup-cloud-environment.sh must export SAFE_CHAIN_VERSION for the installer child process');
}
if (!/corepack enable --install-directory "\$SAFE_CHAIN_BIN" pnpm/.test(script)) {
  err('setup-cloud-environment.sh must enable Corepack pnpm into SAFE_CHAIN_BIN');
}
if (script.includes('unset NVM_DIR')) {
  err('setup-cloud-environment.sh must not unset NVM_DIR; cd / so .nvmrc cannot break the installer');
}
if (/sudo\s+.*corepack/.test(script)) {
  err('setup-cloud-environment.sh must not sudo corepack; use --install-directory');
}
if (/set \+euo pipefail/.test(script) || /\.\s+"\$nvm_script"/.test(script) || /source .*nvm\.sh/.test(script)) {
  err('setup-cloud-environment.sh must not source nvm.sh; run the installer from / instead');
}
if (script.includes('.local/bin')) {
  err('setup-cloud-environment.sh must put Corepack shims in SAFE_CHAIN_BIN, not ~/.local/bin');
}
if (/\|\s*true\b/.test(script) || /\|\s*:(\s|$)/.test(script)) {
  err('setup-cloud-environment.sh must not fall back with || true');
}
if (/curl[^\n]*\|\s*sh/.test(script)) {
  err('setup-cloud-environment.sh must not pipe curl into sh');
}
const scriptSyntax = spawnSync('bash', ['-n', SCRIPT], { encoding: 'utf8' });
if (scriptSyntax.status !== 0) {
  err(`setup-cloud-environment.sh failed bash -n: ${scriptSyntax.stderr || scriptSyntax.stdout}`);
}

const shimSyntax = spawnSync('sh', ['-n', SHIM], { encoding: 'utf8' });
if (shimSyntax.status !== 0) {
  err(`safe-chain-shim.sh failed sh -n: ${shimSyntax.stderr || shimSyntax.stdout}`);
}
if (!/^\| `scripts\/safe-chain-shim\.sh` \| `scripts\/safe-chain-shim\.sh` \|$/m.test(reference)) {
  err('reference.md must copy scripts/safe-chain-shim.sh beside the bootstrap, which fails without it');
}

const lockdown = readFileSync(join(SKILL, 'scripts/lockdown-repo.sh'), 'utf8');
if (!/NEVER check this file into a target repo/.test(lockdown)) {
  err('lockdown-repo.sh must say it is never checked into a target repo');
}
if (!/repo admin runs it last/.test(lockdown)) {
  err('lockdown-repo.sh must say a repo admin runs it last');
}
if (!lockdown.includes('UPSTREAM_REPO="jaredwray/agentic"')) {
  err('lockdown-repo.sh must compare itself to jaredwray/agentic');
}
if (!lockdown.includes('warning: this lockdown-repo.sh is not the latest')) {
  err('lockdown-repo.sh must warn when it is not the latest copy');
}
if (!/check_upstream_script/.test(lockdown)) {
  err('lockdown-repo.sh must call check_upstream_script');
}
const lockdownSyntax = spawnSync('bash', ['-n', join(SKILL, 'scripts/lockdown-repo.sh')], {
  encoding: 'utf8',
});
if (lockdownSyntax.status !== 0) {
  err(`lockdown-repo.sh failed bash -n: ${lockdownSyntax.stderr || lockdownSyntax.stdout}`);
}
if (!lockdown.includes('-X DELETE "repos/$REPO/vulnerability-alerts"')) {
  err('lockdown-repo.sh must disable Dependabot alerts');
}

const lockdownPath = join(SKILL, 'scripts/lockdown-repo.sh');
const lockdownHelp = spawnSync('bash', [lockdownPath, '--help'], { encoding: 'utf8' });
if (lockdownHelp.status !== 0) {
  err(`lockdown-repo.sh --help exited ${lockdownHelp.status}`);
} else if (/warning:/.test(`${lockdownHelp.stdout}${lockdownHelp.stderr}`)) {
  err('lockdown-repo.sh --help must not check upstream (would require network)');
} else if (!/must not contain spaces/.test(lockdownHelp.stdout)) {
  err('lockdown-repo.sh --help must say required-check names must not contain spaces');
}

const spaceChecks = spawnSync('bash', [lockdownPath, '--required-checks', 'foo bar'], {
  encoding: 'utf8',
});
const spaceOut = `${spaceChecks.stdout}${spaceChecks.stderr}`;
if (spaceChecks.status === 0) {
  err('lockdown-repo.sh must reject --required-checks names that contain spaces');
} else if (!/must not contain spaces/.test(spaceOut)) {
  err(`lockdown-repo.sh space rejection message missing (got: ${spaceOut})`);
}

function spacedWorkflowOrJobNames(md) {
  const bad = [];
  for (const [, body] of md.matchAll(/```ya?ml\n([\s\S]*?)```/g)) {
    if (!/^name:/m.test(body) && !/^on:/m.test(body) && !/^jobs:/m.test(body)) continue;
    const wm = body.match(/^name:\s*(.+)$/m);
    if (wm) {
      const n = wm[1].trim().replace(/^['"]|['"]$/g, '');
      if (/\s/.test(n)) bad.push(n);
    }
    for (const jm of body.matchAll(/^ {4}name:\s*(.+)$/gm)) {
      const n = jm[1].trim().replace(/^['"]|['"]$/g, '');
      if (/\s/.test(n)) bad.push(n);
    }
  }
  return bad;
}

const spacedRef = spacedWorkflowOrJobNames(reference);
if (spacedRef.length) {
  err(`reference.md workflow/job names must not contain spaces: ${spacedRef.join(', ')}`);
}
for (const [name, text] of rules) {
  // Rules files hold job fragments, so every job-level `name:` in a YAML fence is checked.
  for (const [, yaml] of text.matchAll(/```ya?ml\n([\s\S]*?)```/g)) {
    for (const [, jobName] of yaml.matchAll(/^ {4}name:\s*(.+)$/gm)) {
      if (/\s/.test(jobName.trim())) err(`ecosystems/${name}: job name "${jobName.trim()}" must not contain spaces`);
    }
  }
}

const wfDir = join(ROOT, '.github/workflows');
for (const file of readdirSync(wfDir)) {
  if (!/\.ya?ml$/.test(file)) continue;
  const text = readFileSync(join(wfDir, file), 'utf8');
  const m = text.match(/^name:\s*(.+)$/m);
  if (!m) {
    err(`.github/workflows/${file}: workflow missing name:`);
    continue;
  }
  const name = m[1].trim().replace(/^['"]|['"]$/g, '');
  if (/\s/.test(name)) {
    err(`.github/workflows/${file}: workflow name "${name}" must not contain spaces`);
  }
}

const upstreamDir = mkdtempSync(join(tmpdir(), 'lockdown-upstream-'));
try {
  const fakeGh = join(upstreamDir, 'gh');
  writeFileSync(
    fakeGh,
    `#!/bin/sh
if printf '%s' "$*" | grep -q 'application/vnd.github.raw'; then
  printf 'not-the-real-lockdown-repo.sh\\n'
  exit 0
fi
exit 1
`,
    { mode: 0o755 },
  );
  const stale = spawnSync('bash', [lockdownPath], {
    encoding: 'utf8',
    env: { PATH: `${upstreamDir}:${process.env.PATH}`, LANG: 'C', HOME: upstreamDir },
  });
  const staleOut = `${stale.stdout}${stale.stderr}`;
  if (!/not the latest from jaredwray\/agentic/.test(staleOut)) {
    err(`lockdown-repo.sh must warn when it differs from upstream (got: ${staleOut})`);
  }

  writeFileSync(
    fakeGh,
    `#!/bin/sh
if printf '%s' "$*" | grep -q 'application/vnd.github.raw'; then
  cat '${lockdownPath.replace(/'/g, `'\\''`)}'
  exit 0
fi
exit 1
`,
    { mode: 0o755 },
  );
  const current = spawnSync('bash', [lockdownPath], {
    encoding: 'utf8',
    env: { PATH: `${upstreamDir}:${process.env.PATH}`, LANG: 'C', HOME: upstreamDir },
  });
  const currentOut = `${current.stdout}${current.stderr}`;
  if (/not the latest from jaredwray\/agentic/.test(currentOut)) {
    err(`lockdown-repo.sh must not warn when it matches upstream (got: ${currentOut})`);
  }

  writeFileSync(fakeGh, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const offline = spawnSync('bash', [lockdownPath], {
    encoding: 'utf8',
    env: { PATH: `${upstreamDir}:${process.env.PATH}`, LANG: 'C', HOME: upstreamDir },
  });
  const offlineOut = `${offline.stdout}${offline.stderr}`;
  if (!/could not verify this lockdown-repo\.sh is the latest/.test(offlineOut)) {
    err(`lockdown-repo.sh must warn and continue when upstream is unreachable (got: ${offlineOut})`);
  }
  if (/not the latest from jaredwray\/agentic/.test(offlineOut)) {
    err(`lockdown-repo.sh must not claim it is stale when upstream could not be fetched (got: ${offlineOut})`);
  }

  writeFileSync(fakeGh, '#!/bin/sh\necho "gh: not logged in" >&2\nexit 1\n', { mode: 0o755 });
  const unreadableEnv = { PATH: `${upstreamDir}:${process.env.PATH}`, LANG: 'C', HOME: upstreamDir };
  const sudoRun = spawnSync('bash', [lockdownPath, 'owner/test'], {
    encoding: 'utf8',
    env: { ...unreadableEnv, SUDO_USER: 'someone' },
  });
  const sudoOut = `${sudoRun.stdout}${sudoRun.stderr}`;
  if (sudoRun.status === 0 || !/cannot read repos\/owner\/test/.test(sudoOut)) {
    err(`lockdown-repo.sh must fail when the repo cannot be read (got: ${sudoOut})`);
  }
  if (!/gh: gh: not logged in/.test(sudoOut)) {
    err(`lockdown-repo.sh must show gh's own error when the repo cannot be read (got: ${sudoOut})`);
  }
  if (!/re-run without sudo/.test(sudoOut)) {
    err(`lockdown-repo.sh must say to drop sudo when a sudo run cannot read the repo (got: ${sudoOut})`);
  }
  const plainRun = spawnSync('bash', [lockdownPath, 'owner/test'], { encoding: 'utf8', env: unreadableEnv });
  if (/sudo/.test(`${plainRun.stdout}${plainRun.stderr}`)) {
    err('lockdown-repo.sh must not mention sudo when it was not run under sudo');
  }
} finally {
  rmSync(upstreamDir, { recursive: true, force: true });
}
if (!lockdown.includes('-X DELETE "repos/$REPO/automated-security-fixes"')) {
  err('lockdown-repo.sh must disable Dependabot security updates');
}
if (lockdown.includes('-X PUT "repos/$REPO/vulnerability-alerts"')) {
  err('lockdown-repo.sh must not enable Dependabot alerts');
}
if (!lockdown.includes('-X PUT "repos/$REPO/immutable-releases"')) {
  err('lockdown-repo.sh must enable immutable releases');
}

const forkStepIdx = lockdown.indexOf('step 2 "Workflow run approval for fork PRs"');
if (forkStepIdx === -1) {
  err('lockdown-repo.sh must have step 2 Workflow run approval for fork PRs');
} else {
  const nextStepIdx = lockdown.indexOf('\nstep 3 ', forkStepIdx);
  const forkStep = lockdown.slice(forkStepIdx, nextStepIdx === -1 ? undefined : nextStepIdx);
  if (!forkStep.includes('[[ "$PRIVATE" == "true" ]]')) {
    err('lockdown-repo.sh must skip fork-PR approval when the repo is private');
  }
  if (!forkStep.includes('public repos only')) {
    err('lockdown-repo.sh must explain that fork-PR approval is public-repos-only');
  }
  if (!forkStep.includes('fork-pr-contributor-approval')) {
    err('lockdown-repo.sh must set fork-PR approval on public repos');
  }
}

function writeLockdownGhStub(dir, { privateRepo, callLog, lockdownPath }) {
  const escapedPath = lockdownPath.replace(/'/g, `'\\''`);
  const escapedLog = callLog.replace(/'/g, `'\\''`);
  writeFileSync(
    join(dir, 'gh'),
    `#!/bin/sh
printf '%s\\n' "$*" >> '${escapedLog}'
jq=""
prev=""
path=""
for a in "$@"; do
  if [ "$prev" = "--jq" ]; then jq=$a; fi
  case "$a" in
    repos/*) path=$a ;;
  esac
  prev=$a
done
case "$path" in
  repos/jaredwray/agentic/contents/*)
    cat '${escapedPath}'
    exit 0
    ;;
  repos/owner/test)
    case "$jq" in
      .full_name) printf 'owner/test\\n'; exit 0 ;;
      .private) printf '${privateRepo ? 'true' : 'false'}\\n'; exit 0 ;;
      .default_branch) printf 'main\\n'; exit 0 ;;
      .owner.type) printf 'User\\n'; exit 0 ;;
      .owner.id) printf '1\\n'; exit 0 ;;
      '.permissions.admin // false') printf 'true\\n'; exit 0 ;;
    esac
    exit 1
    ;;
  *fork-pr-contributor-approval*)
    printf 'all_external_contributors\\n'
    exit 0
    ;;
esac
exit 1
`,
    { mode: 0o755 },
  );
}

const forkDir = mkdtempSync(join(tmpdir(), 'lockdown-fork-skip-'));
try {
  const privateLog = join(forkDir, 'private-calls.log');
  const publicLog = join(forkDir, 'public-calls.log');
  writeLockdownGhStub(forkDir, {
    privateRepo: true,
    callLog: privateLog,
    lockdownPath,
  });
  const privateCheck = spawnSync('bash', [lockdownPath, 'owner/test', '--check'], {
    encoding: 'utf8',
    env: { PATH: `${forkDir}:${process.env.PATH}`, LANG: 'C', HOME: forkDir },
  });
  const privateOut = `${privateCheck.stdout}${privateCheck.stderr}`;
  const privateCalls = readFileSync(privateLog, 'utf8');
  if (!/skipped: public repos only — GitHub does not allow fork PR approval on private repositories/.test(privateOut)) {
    err(`lockdown-repo.sh --check on a private repo must skip fork-PR approval (got: ${privateOut})`);
  }
  if (/want approval_policy=all_external_contributors/.test(privateOut)) {
    err(`lockdown-repo.sh --check on a private repo must not fail fork-PR approval (got: ${privateOut})`);
  }
  if (privateCalls.includes('fork-pr-contributor-approval')) {
    err('lockdown-repo.sh must not call the fork-PR approval API on a private repo');
  }

  writeLockdownGhStub(forkDir, {
    privateRepo: false,
    callLog: publicLog,
    lockdownPath,
  });
  const publicCheck = spawnSync('bash', [lockdownPath, 'owner/test', '--check'], {
    encoding: 'utf8',
    env: { PATH: `${forkDir}:${process.env.PATH}`, LANG: 'C', HOME: forkDir },
  });
  const publicOut = `${publicCheck.stdout}${publicCheck.stderr}`;
  const publicCalls = readFileSync(publicLog, 'utf8');
  if (/skipped: public repos only — GitHub does not allow fork PR approval on private repositories/.test(publicOut)) {
    err(`lockdown-repo.sh --check on a public repo must not skip fork-PR approval (got: ${publicOut})`);
  }
  if (!publicCalls.includes('fork-pr-contributor-approval')) {
    err('lockdown-repo.sh must call the fork-PR approval API on a public repo');
  }
} finally {
  rmSync(forkDir, { recursive: true, force: true });
}

const dir = mkdtempSync(join(tmpdir(), 'safe-chain-setup-'));
try {
  const result = spawnSync('bash', [SCRIPT], {
    cwd: dir,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: dir, LANG: 'C' },
  });
  if (result.status === 0) {
    err('setup-cloud-environment.sh must fail closed without a lockfile or requirements file');
  } else if (!/pnpm-lock\.yaml/.test(`${result.stderr}${result.stdout}`)) {
    err(
      `setup-cloud-environment.sh failed without mentioning pnpm-lock.yaml (status ${result.status}): ${result.stderr || result.stdout}`,
    );
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

function writeExec(dir, name, body) {
  writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

// Shell for a fake installer. Like the real one, it can leave the shims to `safe-chain setup-ci`,
// whose generated shims drop their directory from PATH. The fake Safe Chain runs the real command
// with the PATH it was given, as Safe Chain does. No single quotes: callers quote it with them.
const FAKE_SAFE_CHAIN = `mkdir -p "$HOME/.safe-chain/shims" "$HOME/.safe-chain/bin"
cat > "$HOME/.safe-chain/bin/safe-chain" <<"SAFE_CHAIN"
#!/bin/sh
without_shims=\${PATH#"$HOME/.safe-chain/shims:"}
if [ "$1" = setup-ci ]; then
  for name in npm npx pnpm pnpx pip pip3 pipx uv uvx poetry pdm python python3; do
    printf "%s\\n" "#!/bin/sh" \
      "PATH=\\\${PATH#\\"\\$HOME/.safe-chain/shims:\\"} exec safe-chain $name \\"\\$@\\"" \
      > "$HOME/.safe-chain/shims/$name"
    chmod +x "$HOME/.safe-chain/shims/$name"
  done
  exit 0
fi
real=$(PATH=$without_shims command -v "$1") || exit 127
shift
exec "$real" "$@"
SAFE_CHAIN
chmod +x "$HOME/.safe-chain/bin/safe-chain"`;

function runBootstrap({ home, cwd, pathDir, systemPath = '/usr/bin:/bin', extraEnv = {} }) {
  // The bootstrap reads package.json with node. Test PATHs hide the host node, so expose it
  // without exposing host pnpm, uv, or pipx that sit beside it.
  if (existsSync(pathDir) && !existsSync(join(pathDir, 'node'))) {
    symlinkSync(process.execPath, join(pathDir, 'node'));
  }
  return spawnSync('bash', [SCRIPT], {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: `${pathDir}:${systemPath}`,
      HOME: home,
      LANG: 'C',
      ...extraEnv,
    },
  });
}

const nvmDir = mkdtempSync(join(tmpdir(), 'safe-chain-nvm-'));
try {
  const home = join(nvmDir, 'home');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(nvmDir, 'pnpm-lock.yaml'), '');
  writeFileSync(join(nvmDir, 'package.json'), JSON.stringify({ name: 'x' }));
  writeFileSync(join(nvmDir, '.nvmrc'), 'v99.0.0\n');
  const bin = join(nvmDir, 'bin');
  mkdirSync(bin);
  writeExec(bin, 'pnpm', 'exit 0');
  writeExec(
    bin,
    'curl',
    `out=""
prev=""
for a in "$@"; do
  if [ "$prev" = "-o" ]; then out=$a; fi
  prev=$a
done
printf '%s\\n' '#!/bin/sh
if [ -f .nvmrc ]; then
  echo "installer ran in repo" >&2
  exit 3
fi
${FAKE_SAFE_CHAIN}
exit 0' > "$out"`,
  );
  writeExec(bin, 'sha256sum', 'exit 0');
  const result = runBootstrap({
    home,
    cwd: nvmDir,
    pathDir: bin,
    extraEnv: { NVM_DIR: '/tmp/fake-nvm' },
  });
  const out = `${result.stderr}${result.stdout}`;
  if (result.status !== 0) {
    err(`setup-cloud-environment.sh must run the installer from / so .nvmrc cannot abort it (got ${result.status}: ${out})`);
  }
} finally {
  rmSync(nvmDir, { recursive: true, force: true });
}

const corepackDir = mkdtempSync(join(tmpdir(), 'safe-chain-corepack-'));
try {
  const home = join(corepackDir, 'home');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(corepackDir, 'pnpm-lock.yaml'), '');
  writeFileSync(
    join(corepackDir, 'package.json'),
    JSON.stringify({ name: 'x', packageManager: PNPM_PIN }),
  );
  const bin = join(corepackDir, 'bin');
  mkdirSync(bin);
  const log = join(corepackDir, 'corepack.log');
  writeExec(
    bin,
    'corepack',
    `printf '%s\\n' "$*" >> '${log.replace(/'/g, `'\\''`)}'
prev=""
for a in "$@"; do
  if [ "$prev" = "--install-directory" ]; then
    mkdir -p "$a"
    exit 0
  fi
  prev=$a
done
echo 'Error: EACCES: permission denied, symlink ../lib/node_modules/corepack/dist/pnpm.js -> /usr/local/bin/pnpm' >&2
exit 1`,
  );
  const systemPath = writeSystemTools(join(corepackDir, 'tools'));
  const result = runBootstrap({ home, cwd: corepackDir, pathDir: bin, systemPath });
  const out = `${result.stderr}${result.stdout}`;
  const logged = readFileSync(log, 'utf8');
  if (!logged.includes('--install-directory') || !logged.includes('.safe-chain/bin') || !/\bpnpm\b/.test(logged)) {
    err(`setup-cloud-environment.sh must enable Corepack pnpm into ~/.safe-chain/bin (got: ${logged || out})`);
  }
  if (logged.includes('.local/bin')) {
    err('setup-cloud-environment.sh must not install Corepack shims into ~/.local/bin');
  }
  if (result.status === 0) {
    err('setup-cloud-environment.sh must not succeed without pnpm after corepack enable');
  } else if (!/pnpm is required/.test(out)) {
    err(
      `setup-cloud-environment.sh must not abort on corepack EACCES; must reach the pnpm check (got ${result.status}: ${out})`,
    );
  }
} finally {
  rmSync(corepackDir, { recursive: true, force: true });
}

const skipCorepackDir = mkdtempSync(join(tmpdir(), 'safe-chain-skip-corepack-'));
try {
  const home = join(skipCorepackDir, 'home');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(skipCorepackDir, 'pnpm-lock.yaml'), '');
  writeFileSync(
    join(skipCorepackDir, 'package.json'),
    JSON.stringify({ name: 'x', packageManager: PNPM_PIN }),
  );
  const bin = join(skipCorepackDir, 'bin');
  mkdirSync(bin);
  const log = join(skipCorepackDir, 'corepack.log');
  writeFileSync(log, '');
  writeExec(bin, 'pnpm', 'exit 0');
  writeExec(bin, 'corepack', `printf '%s\\n' "$*" >> '${log.replace(/'/g, `'\\''`)}'; exit 1`);
  writeExec(
    bin,
    'curl',
    `out=""
prev=""
for a in "$@"; do
  if [ "$prev" = "-o" ]; then out=$a; fi
  prev=$a
done
printf '%s\\n' '#!/bin/sh
${FAKE_SAFE_CHAIN}
exit 0' > "$out"`,
  );
  writeExec(bin, 'sha256sum', 'exit 0');
  const result = runBootstrap({ home, cwd: skipCorepackDir, pathDir: bin });
  const out = `${result.stderr}${result.stdout}`;
  if (result.status !== 0) {
    err(`setup-cloud-environment.sh must skip corepack when pnpm is already on PATH (got ${result.status}: ${out})`);
  }
  if (readFileSync(log, 'utf8').trim() !== '') {
    err('setup-cloud-environment.sh must not call corepack enable when pnpm is already on PATH');
  }
} finally {
  rmSync(skipCorepackDir, { recursive: true, force: true });
}

const claudeHookDir = mkdtempSync(join(tmpdir(), 'safe-chain-claude-hook-'));
try {
  const project = join(claudeHookDir, 'project');
  mkdirSync(join(project, 'scripts'), { recursive: true });
  mkdirSync(join(project, '.claude/hooks'), { recursive: true });
  writeFileSync(join(project, 'scripts/setup-cloud-environment.sh'), readFileSync(SCRIPT));
  writeFileSync(join(project, '.claude/hooks/session-start.sh'), readFileSync(CLAUDE_HOOK_SCRIPT));
  const envFile = join(claudeHookDir, 'claude-env.sh');
  const runHook = (extraEnv) =>
    spawnSync('bash', ['-c', CLAUDE_HOOK], {
      cwd: claudeHookDir,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: claudeHookDir,
        LANG: 'C',
        CLAUDE_PROJECT_DIR: project,
        CLAUDE_ENV_FILE: envFile,
        ...extraEnv,
      },
    });
  const local = runHook({});
  if (local.status !== 0 || `${local.stdout}${local.stderr}`.trim() !== '') {
    err(`.claude/settings.json hook must be a silent no-op outside cloud sessions (got ${local.status}: ${local.stdout}${local.stderr})`);
  }
  if (existsSync(envFile)) {
    err('session-start.sh must not touch CLAUDE_ENV_FILE outside cloud sessions');
  }
  // The project has no pnpm-lock.yaml, so reaching the bootstrap from another cwd fails on that check.
  const cloud = runHook({ CLAUDE_CODE_REMOTE: 'true' });
  if (cloud.stdout.trim() !== '') {
    err(`session-start.sh must keep the install log off stdout (got: ${cloud.stdout})`);
  }
  if (cloud.status === 0 || !/pnpm-lock\.yaml/.test(cloud.stderr)) {
    err(`.claude/settings.json hook must run the bootstrap from CLAUDE_PROJECT_DIR in cloud sessions (got ${cloud.status}: ${cloud.stdout}${cloud.stderr})`);
  }
  const want = `export PATH="${claudeHookDir}/.safe-chain/shims:${claudeHookDir}/.safe-chain/bin:$PATH"`;
  const written = existsSync(envFile) ? readFileSync(envFile, 'utf8') : '';
  if (!written.includes(want)) {
    err(`a failed session-start bootstrap must still write the shim PATH to CLAUDE_ENV_FILE (got: ${written})`);
  }
} finally {
  rmSync(claudeHookDir, { recursive: true, force: true });
}

const claudeEnvDir = mkdtempSync(join(tmpdir(), 'safe-chain-claude-env-'));
try {
  const home = join(claudeEnvDir, 'home');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(claudeEnvDir, 'pnpm-lock.yaml'), '');
  writeFileSync(join(claudeEnvDir, 'package.json'), JSON.stringify({ name: 'x' }));
  const want = `export PATH="${home}/.safe-chain/shims:${home}/.safe-chain/bin:$PATH"`;
  // Lines that only mention the shims must not count: without ~/.safe-chain/bin on PATH the
  // shims cannot reach Safe Chain.
  const envFile = join(claudeEnvDir, 'claude-env.sh');
  writeFileSync(envFile, '# ~/.safe-chain/shims\nexport PATH="$HOME/.safe-chain/shims:$PATH"\n');
  const bin = join(claudeEnvDir, 'bin');
  mkdirSync(bin);
  // A failed install must still leave Claude's later Bash commands shimmed, and a package manager
  // that a package script starts must find the shim again.
  writeExec(
    bin,
    'pnpm',
    `if [ "$1" = install ]; then
  grep -Fqx '${want}' "$CLAUDE_ENV_FILE" || exit 3
  [ "$(command -v pnpm)" = "$HOME/.safe-chain/shims/pnpm" ] || { echo "a nested pnpm skips Safe Chain" >&2; exit 4; }
fi
exit 0`,
  );
  writeExec(
    bin,
    'curl',
    `out=""
prev=""
for a in "$@"; do
  if [ "$prev" = "-o" ]; then out=$a; fi
  prev=$a
done
printf '%s\\n' '#!/bin/sh
${FAKE_SAFE_CHAIN}
exit 0' > "$out"`,
  );
  writeExec(bin, 'sha256sum', 'exit 0');
  for (const attempt of ['first', 'repeat']) {
    const result = runBootstrap({ home, cwd: claudeEnvDir, pathDir: bin, extraEnv: { CLAUDE_ENV_FILE: envFile } });
    if (result.status !== 0) {
      err(`setup-cloud-environment.sh must write CLAUDE_ENV_FILE before pnpm install (${attempt} run got ${result.status}: ${result.stderr || result.stdout})`);
    }
  }
  // Without ~/.safe-chain/bin on PATH the shim cannot reach Safe Chain. It must not run the real pnpm.
  const unprotected = spawnSync('sh', ['-c', 'pnpm --version'], {
    encoding: 'utf8',
    env: { PATH: `${home}/.safe-chain/shims:${bin}:/usr/bin:/bin`, HOME: home, LANG: 'C' },
  });
  if (unprotected.status === 0 || !/safe-chain is not on PATH/.test(unprotected.stderr)) {
    err(`safe-chain-shim.sh must refuse to run without Safe Chain (got ${unprotected.status}: ${unprotected.stdout}${unprotected.stderr})`);
  }
  const written = existsSync(envFile) ? readFileSync(envFile, 'utf8') : '';
  if (written.split(want).length - 1 !== 1) {
    err(`setup-cloud-environment.sh must append the shim PATH to CLAUDE_ENV_FILE exactly once (got: ${written})`);
  }
} finally {
  rmSync(claudeEnvDir, { recursive: true, force: true });
}

// Claude Code keeps the session running after a failed SessionStart hook.
const claudeFailDir = mkdtempSync(join(tmpdir(), 'safe-chain-claude-fail-'));
try {
  const home = join(claudeFailDir, 'home');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(claudeFailDir, 'pnpm-lock.yaml'), '');
  writeFileSync(join(claudeFailDir, 'package.json'), JSON.stringify({ name: 'x' }));
  const envFile = join(claudeFailDir, 'claude-env.sh');
  const bin = join(claudeFailDir, 'bin');
  mkdirSync(bin);
  writeExec(bin, 'pnpm', 'exit 0');
  writeExec(bin, 'curl', 'exit 22');
  const result = runBootstrap({ home, cwd: claudeFailDir, pathDir: bin, extraEnv: { CLAUDE_ENV_FILE: envFile } });
  // What Claude Code runs for a later Bash command: CLAUDE_ENV_FILE, then the command.
  const later = spawnSync('bash', ['-c', `. '${envFile}' && pnpm install`], {
    cwd: claudeFailDir,
    encoding: 'utf8',
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, LANG: 'C' },
  });
  if (result.status === 0 || later.status === 0 || !/Safe Chain is not set up/.test(`${later.stdout}${later.stderr}`)) {
    err(
      `a failed bootstrap must leave Claude's package managers blocked, not unprotected (bootstrap ${result.status}; later pnpm ${later.status}: ${later.stdout}${later.stderr})`,
    );
  }
  // `python -m pip` never reaches the pip stub, so the interpreter stubs must refuse it — in each
  // spelling Python accepts — and still run Python for everything else.
  writeExec(bin, 'python3', 'printf "real python3 %s\\n" "$*"');
  const python = (args) =>
    spawnSync('bash', ['-c', `. '${envFile}' && python3 ${args}`], {
      cwd: claudeFailDir,
      encoding: 'utf8',
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, LANG: 'C' },
    });
  for (const args of [
    '-m pip install x',
    '-mpip install x',
    '-I -m pip install x',
    '-Im pip install x',
    '-Impip install x',
    '-BW ignore -m pip install x',
    '--check-hash-based-pycs default -m pip install x',
    '-W ignore -m uv pip install x',
    '-m pip.__main__ install x',
    '-mpip._internal.cli.main install x',
    '-m pip3 install x',
    '-m pdm install x',
    '-m runpy pip install x',
    '-m runpy pip.__main__',
    '-m runpy pipx',
    '-m runpy uv',
    '-m runpy poetry',
    '-m runpy pdm',
    '-m runpy runpy pip',
    '-m cProfile -m pip install x',
    '-m cProfile -s cumtime -m pip install x',
    '-m profile -m pip install x',
    '-m pdb -c continue -m pip install x',
    '-m pdb -mc continue pip install x',
    '-m runpy cProfile -m pip install x',
    '-m cProfile -m runpy pip install x',
    '-m cProfile -mo out.prof pip install x',
    '-m cProfile --sor cumtime -m pip install x',
    '-m profile --o=out.prof -m pip install x',
    '-m pdb --comm continue -m pip install x',
    '-m pdb -m venv -m pip install x',
    '-m pdb -c c -c c -m runpy x pip install x',
    '-m trace --count --module pip install x',
    '-m profiling.tracing -m pip install x',
    '-m profiling.sampling run -m pip install x',
  ]) {
    const run = python(args);
    if (run.status === 0 || !/Safe Chain is not set up/.test(run.stderr)) {
      err(`a failed bootstrap must block "python3 ${args}" (got ${run.status}: ${run.stdout}${run.stderr})`);
    }
  }
  for (const args of [
    'script.py -m pip',
    '-m venv .venv',
    '-m runpy venv .venv',
    '-m cProfile -m venv .venv',
    '-m cProfile script.py',
    '-m profile -m pipdeptree',
    '-m pdb -c continue script.py',
    '-m pdb -c continue script.py -m pip',
    '-m pdb -cm pip',
    '-m trace --count -m script.py',
    '-m trace --count script.py --module pip',
    '-m profiling.sampling run script.py -m pip',
    '-m pipdeptree',
    '-c "import pip"',
    "-Xfoo=m pip.py",
    "-Wignore::m pip.py",
    "-c'import random' pip",
    "-c'print(1)' -m pip",
    '- -m pip',
  ]) {
    const run = python(args);
    if (run.status !== 0 || !run.stdout.startsWith('real python3 ')) {
      err(`a failed bootstrap must still run "python3 ${args}" (got ${run.status}: ${run.stdout}${run.stderr})`);
    }
  }
} finally {
  rmSync(claudeFailDir, { recursive: true, force: true });
}

// A curl stub whose "installer" installs only the fake Safe Chain.
function writeFakeInstaller(bin) {
  writeExec(
    bin,
    'curl',
    `out=""
prev=""
for a in "$@"; do
  if [ "$prev" = "-o" ]; then out=$a; fi
  prev=$a
done
printf '%s\\n' '#!/bin/sh
${FAKE_SAFE_CHAIN}
exit 0' > "$out"`,
  );
  writeExec(bin, 'sha256sum', 'exit 0');
}

// A directory that holds only the system utilities the bootstrap needs, for a case that depends
// on a tool being absent: /usr/bin on a developer machine or a CI image may have pnpm, pipx or uv.
function writeSystemTools(dir) {
  mkdirSync(dir, { recursive: true });
  for (const tool of ['bash', 'sh', 'env', 'cat', 'mktemp', 'rm', 'dirname', 'mkdir', 'grep', 'chmod', 'cp', 'git']) {
    const found = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
    if (!found) {
      err(`validate-safe-chain-setup needs ${tool} on PATH`);
      continue;
    }
    symlinkSync(found, join(dir, tool));
  }
  return dir;
}

// A package-manager stub that records the directory and arguments of each call.
function writeLoggingTool(bin, name, log) {
  writeExec(bin, name, `printf '%s %s %s\\n' '${name}' "$(basename "$PWD")" "$*" >> '${log.replace(/'/g, `'\\''`)}'`);
}

// One repo, two ecosystems, neither lockfile at the root: each frozen install runs beside its lock.
const polyglotDir = mkdtempSync(join(tmpdir(), 'safe-chain-polyglot-'));
try {
  const home = join(polyglotDir, 'home');
  const repo = join(polyglotDir, 'repo');
  const bin = join(polyglotDir, 'bin');
  const log = join(polyglotDir, 'calls.log');
  for (const d of [home, bin, join(repo, 'web'), join(repo, 'api')]) mkdirSync(d, { recursive: true });
  writeFileSync(log, '');
  writeFileSync(join(repo, 'web/pnpm-lock.yaml'), '');
  writeFileSync(join(repo, 'web/package.json'), JSON.stringify({ name: 'web' }));
  writeFileSync(join(repo, 'api/uv.lock'), '');
  const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args]);
  git('init', '-q');
  git('add', '-A');
  writeFakeInstaller(bin);
  writeLoggingTool(bin, 'pnpm', log);
  writeLoggingTool(bin, 'uv', log);
  const result = runBootstrap({ home, cwd: join(repo, 'api'), pathDir: bin });
  const calls = readFileSync(log, 'utf8');
  if (result.status !== 0) {
    err(`setup-cloud-environment.sh must install a repo with nested pnpm and uv roots (got ${result.status}: ${result.stderr || result.stdout})`);
  }
  if (!calls.includes('pnpm web install --frozen-lockfile') || !calls.includes('uv api sync --locked')) {
    err(`setup-cloud-environment.sh must run each frozen install in its lockfile's directory (got: ${calls})`);
  }
} finally {
  rmSync(polyglotDir, { recursive: true, force: true });
}

// A uv or poetry root on a machine without that tool fails closed before Safe Chain is downloaded.
// pipx must not fetch an unpinned copy.
for (const tool of ['uv', 'poetry']) {
  const pipxDir = mkdtempSync(join(tmpdir(), `safe-chain-${tool}-`));
  try {
    const home = join(pipxDir, 'home');
    const bin = join(pipxDir, 'bin');
    const log = join(pipxDir, 'calls.log');
    const ghPath = join(pipxDir, 'github-path');
    mkdirSync(home, { recursive: true });
    mkdirSync(bin);
    writeFileSync(log, '');
    writeFileSync(ghPath, '');
    writeFileSync(join(pipxDir, `${tool}.lock`), '');
    writeExec(
      bin,
      'curl',
      `printf 'curl %s\\n' "$*" >> '${log.replace(/'/g, `'\\''`)}'
out=""
prev=""
for a in "$@"; do
  if [ "$prev" = "-o" ]; then out=$a; fi
  prev=$a
done
printf '%s\\n' '#!/bin/sh
${FAKE_SAFE_CHAIN}
exit 0' > "$out"`,
    );
    writeExec(bin, 'sha256sum', 'exit 0');
    const systemPath = writeSystemTools(join(pipxDir, 'tools'));
    const missing = runBootstrap({
      home,
      cwd: pipxDir,
      pathDir: bin,
      systemPath,
      extraEnv: { GITHUB_PATH: ghPath },
    });
    const missingOut = `${missing.stderr}${missing.stdout}`;
    if (missing.status === 0 || !new RegExp(`${tool} is required`).test(missingOut)) {
      err(`setup-cloud-environment.sh must fail closed when ${tool}.lock has no ${tool} (got ${missing.status}: ${missingOut})`);
    }
    if (readFileSync(log, 'utf8').includes('curl') || existsSync(join(home, '.profile')) || readFileSync(ghPath, 'utf8') !== '') {
      err(`setup-cloud-environment.sh must reject a missing ${tool} before downloading Safe Chain or writing PATH (got: ${readFileSync(log, 'utf8')})`);
    }
    writeExec(bin, 'pipx', `printf 'pipx %s\\n' "$*" >> '${log.replace(/'/g, `'\\''`)}'\nexit 0`);
    const withPipx = runBootstrap({
      home,
      cwd: pipxDir,
      pathDir: bin,
      systemPath,
      extraEnv: { GITHUB_PATH: ghPath },
    });
    const calls = readFileSync(log, 'utf8');
    const pipxOut = `${withPipx.stderr}${withPipx.stdout}`;
    if (withPipx.status === 0 || !new RegExp(`${tool} is required`).test(pipxOut)) {
      err(
        `setup-cloud-environment.sh must fail closed when ${tool} is missing even if pipx is on PATH (got ${withPipx.status}: ${pipxOut})`,
      );
    }
    if (new RegExp(`pipx|install ${tool}`).test(calls)) {
      err(`setup-cloud-environment.sh must not pipx-install ${tool} (got: ${calls})`);
    }
  } finally {
    rmSync(pipxDir, { recursive: true, force: true });
  }
}

// A pin on one lockfile must not enable Corepack while the root or a sibling lockfile has none.
const nestedPmDir = mkdtempSync(join(tmpdir(), 'safe-chain-nested-pm-'));
try {
  const home = join(nestedPmDir, 'home');
  const repo = join(nestedPmDir, 'repo');
  const bin = join(nestedPmDir, 'bin');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(repo, 'aaa'), { recursive: true });
  mkdirSync(join(repo, 'mmm'), { recursive: true });
  mkdirSync(bin);
  writeFileSync(join(repo, 'aaa/pnpm-lock.yaml'), '');
  writeFileSync(join(repo, 'aaa/package.json'), JSON.stringify({ name: 'aaa' }));
  writeFileSync(join(repo, 'mmm/pnpm-lock.yaml'), '');
  writeFileSync(
    join(repo, 'mmm/package.json'),
    JSON.stringify({ name: 'mmm', packageManager: PNPM_PIN }),
  );
  writeFileSync(join(repo, 'pnpm-lock.yaml'), '');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'root' }));
  const git = (...args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  const init = git('init', '-q');
  if (init.status !== 0) err(`nested packageManager fixture: git init failed: ${init.stderr}`);
  const add = git('add', '-A');
  if (add.status !== 0) err(`nested packageManager fixture: git add failed: ${add.stderr}`);
  const log = join(nestedPmDir, 'corepack.log');
  writeFileSync(log, '');
  writeExec(
    bin,
    'corepack',
    `printf '%s\\n' "$*" >> '${log.replace(/'/g, `'\\''`)}'
prev=""
for a in "$@"; do
  if [ "$prev" = "--install-directory" ]; then
    mkdir -p "$a"
    exit 0
  fi
  prev=$a
done
exit 1`,
  );
  const systemPath = writeSystemTools(join(nestedPmDir, 'tools'));
  const result = runBootstrap({ home, cwd: repo, pathDir: bin, systemPath });
  const out = `${result.stderr}${result.stdout}`;
  const logged = readFileSync(log, 'utf8');
  if (logged.trim() !== '') {
    err(`setup-cloud-environment.sh must not enable Corepack when another pnpm lockfile has no pin (got: ${logged})`);
  }
  if (result.status === 0 || !/pnpm is required/.test(out)) {
    err(
      `setup-cloud-environment.sh must fail closed when a later lockfile's pin does not cover the root (got ${result.status}: ${out})`,
    );
  }
} finally {
  rmSync(nestedPmDir, { recursive: true, force: true });
}

// A Yarn packageManager, or the text "packageManager" outside the field, does not enable Corepack.
const notPnpmDir = mkdtempSync(join(tmpdir(), 'safe-chain-not-pnpm-'));
try {
  const home = join(notPnpmDir, 'home');
  const repo = join(notPnpmDir, 'repo');
  const bin = join(notPnpmDir, 'bin');
  const log = join(notPnpmDir, 'corepack.log');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(repo, 'mmm'), { recursive: true });
  mkdirSync(bin);
  writeFileSync(log, '');
  writeFileSync(join(repo, 'pnpm-lock.yaml'), '');
  writeFileSync(
    join(repo, 'package.json'),
    JSON.stringify({ name: 'root', description: 'see "packageManager" docs' }),
  );
  writeFileSync(join(repo, 'mmm/pnpm-lock.yaml'), '');
  writeFileSync(
    join(repo, 'mmm/package.json'),
    JSON.stringify({ name: 'mmm', packageManager: 'yarn@4.9.0+sha512.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }),
  );
  const git = (...args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  if (git('init', '-q').status !== 0 || git('add', '-A').status !== 0) {
    err('non-pnpm packageManager fixture: git init failed');
  }
  writeExec(bin, 'corepack', `printf '%s\\n' "$*" >> '${log.replace(/'/g, `'\\''`)}'; exit 0`);
  const systemPath = writeSystemTools(join(notPnpmDir, 'tools'));
  const result = runBootstrap({ home, cwd: repo, pathDir: bin, systemPath });
  const out = `${result.stderr}${result.stdout}`;
  if (result.status === 0 || !/pnpm is required/.test(out)) {
    err(
      `setup-cloud-environment.sh must not treat Yarn or incidental packageManager text as a pnpm pin (got ${result.status}: ${out})`,
    );
  }
  if (readFileSync(log, 'utf8').trim() !== '') {
    err(`setup-cloud-environment.sh must not enable Corepack for a non-pnpm packageManager (got: ${readFileSync(log, 'utf8')})`);
  }
} finally {
  rmSync(notPnpmDir, { recursive: true, force: true });
}

// Corepack's shim uses a default release at a directory with no packageManager. A nested pin must
// not make the repo root run that default, and a nested install must run in the nested directory.
function writeCorepackPnpm(bin, pnpmLog) {
  const log = `${pnpmLog.replace(/'/g, `'\\''`)}`;
  writeExec(
    bin,
    'corepack',
    `prev=""
for a in "$@"; do
  if [ "$prev" = "--install-directory" ]; then
    mkdir -p "$a"
    printf '%s\\n' '#!/bin/sh
printf "%s %s\\n" "$PWD" "$*" >> '"'"'${log}'"'"'
exit 0' > "$a/pnpm"
    chmod +x "$a/pnpm"
    exit 0
  fi
  prev=$a
done
echo 'corepack enable missed --install-directory' >&2
exit 1`,
  );
}

const corepackDefaultDir = mkdtempSync(join(tmpdir(), 'safe-chain-corepack-default-'));
try {
  const home = join(corepackDefaultDir, 'home');
  const repo = join(corepackDefaultDir, 'repo');
  const bin = join(corepackDefaultDir, 'bin');
  const pnpmLog = join(corepackDefaultDir, 'pnpm.log');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(repo, 'mmm'), { recursive: true });
  mkdirSync(bin);
  writeFileSync(pnpmLog, '');
  writeFileSync(join(repo, 'pnpm-lock.yaml'), '');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'root' }));
  writeFileSync(join(repo, 'mmm/pnpm-lock.yaml'), '');
  writeFileSync(
    join(repo, 'mmm/package.json'),
    JSON.stringify({ name: 'mmm', packageManager: PNPM_PIN }),
  );
  const git = (...args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  if (git('init', '-q').status !== 0 || git('add', '-A').status !== 0) {
    err('corepack default fixture: git init failed');
  }
  writeCorepackPnpm(bin, pnpmLog);
  writeFakeInstaller(bin);
  const systemPath = writeSystemTools(join(corepackDefaultDir, 'tools'));
  const result = runBootstrap({ home, cwd: repo, pathDir: bin, systemPath });
  const out = `${result.stderr}${result.stdout}`;
  const calls = readFileSync(pnpmLog, 'utf8');
  if (result.status === 0 || !/pnpm is required/.test(out)) {
    err(
      `setup-cloud-environment.sh must not enable Corepack for a root lock with no packageManager (got ${result.status}: ${out})`,
    );
  }
  if (calls.trim() !== '' || existsSync(join(home, '.safe-chain/bin/pnpm'))) {
    err(`setup-cloud-environment.sh must not install or run Corepack pnpm when a lockfile has no pin (got: ${calls})`);
  }
} finally {
  rmSync(corepackDefaultDir, { recursive: true, force: true });
}

const corepackNestedDir = mkdtempSync(join(tmpdir(), 'safe-chain-corepack-nested-'));
try {
  const home = join(corepackNestedDir, 'home');
  const repo = join(corepackNestedDir, 'repo');
  const bin = join(corepackNestedDir, 'bin');
  const pnpmLog = join(corepackNestedDir, 'pnpm.log');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(repo, 'mmm'), { recursive: true });
  mkdirSync(bin);
  writeFileSync(pnpmLog, '');
  writeFileSync(join(repo, 'mmm/pnpm-lock.yaml'), '');
  writeFileSync(
    join(repo, 'mmm/package.json'),
    JSON.stringify({ name: 'mmm', packageManager: PNPM_PIN }),
  );
  const git = (...args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  if (git('init', '-q').status !== 0 || git('add', '-A').status !== 0) {
    err('corepack nested fixture: git init failed');
  }
  writeCorepackPnpm(bin, pnpmLog);
  writeFakeInstaller(bin);
  const systemPath = writeSystemTools(join(corepackNestedDir, 'tools'));
  const result = runBootstrap({ home, cwd: repo, pathDir: bin, systemPath });
  const out = `${result.stderr}${result.stdout}`;
  const calls = readFileSync(pnpmLog, 'utf8');
  if (result.status !== 0) {
    err(`setup-cloud-environment.sh must install a nested pnpm root from its own directory (got ${result.status}: ${out})`);
  }
  const nested = join(repo, 'mmm');
  if (!calls.includes(`${nested} safe-chain-verify`) || !calls.includes(`${nested} install --frozen-lockfile`)) {
    err(`setup-cloud-environment.sh must run pnpm inside the directory that declares packageManager (got: ${calls})`);
  }
  if (calls.split('\n').some((line) => line.startsWith(`${repo} `))) {
    err(`setup-cloud-environment.sh must not run pnpm at the repo root when the pin is nested (got: ${calls})`);
  }
} finally {
  rmSync(corepackNestedDir, { recursive: true, force: true });
}

// A pnpm left in ~/.safe-chain/bin by an earlier Corepack enable stays on PATH. It is still
// Corepack's shim, so a lockfile with no hashed pin must fail closed and must not run pnpm.
const persistedShimDir = mkdtempSync(join(tmpdir(), 'safe-chain-persisted-shim-'));
try {
  const home = join(persistedShimDir, 'home');
  const repo = join(persistedShimDir, 'repo');
  const bin = join(home, '.safe-chain/bin');
  const pnpmLog = join(persistedShimDir, 'pnpm.log');
  mkdirSync(repo, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(pnpmLog, '');
  writeFileSync(join(repo, 'pnpm-lock.yaml'), '');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'root' }));
  const git = (...args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  if (git('init', '-q').status !== 0 || git('add', '-A').status !== 0) {
    err('persisted corepack shim fixture: git init failed');
  }
  writeLoggingTool(bin, 'pnpm', pnpmLog);
  writeFakeInstaller(bin);
  const result = runBootstrap({ home, cwd: repo, pathDir: bin });
  const out = `${result.stderr}${result.stdout}`;
  const calls = readFileSync(pnpmLog, 'utf8');
  if (result.status === 0 || !/no packageManager/.test(out)) {
    err(
      `setup-cloud-environment.sh must refuse a persisted Corepack pnpm when no hashed pin applies (got ${result.status}: ${out})`,
    );
  }
  if (calls.trim() !== '') {
    err(`setup-cloud-environment.sh must not run a persisted Corepack pnpm before that refusal (got: ${calls})`);
  }
} finally {
  rmSync(persistedShimDir, { recursive: true, force: true });
}

// A system pnpm earlier on PATH must not hide a Corepack shim left in ~/.safe-chain/bin.
// The bootstrap puts that directory first before it runs pnpm.
const shadowedShimDir = mkdtempSync(join(tmpdir(), 'safe-chain-shadowed-shim-'));
try {
  const home = join(shadowedShimDir, 'home');
  const repo = join(shadowedShimDir, 'repo');
  const sys = join(shadowedShimDir, 'sys');
  const shimBin = join(home, '.safe-chain/bin');
  const pnpmLog = join(shadowedShimDir, 'pnpm.log');
  const curlLog = join(shadowedShimDir, 'curl.log');
  mkdirSync(repo, { recursive: true });
  mkdirSync(sys, { recursive: true });
  mkdirSync(shimBin, { recursive: true });
  writeFileSync(pnpmLog, '');
  writeFileSync(curlLog, '');
  writeFileSync(join(repo, 'pnpm-lock.yaml'), '');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'root' }));
  const git = (...args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  if (git('init', '-q').status !== 0 || git('add', '-A').status !== 0) {
    err('shadowed corepack shim fixture: git init failed');
  }
  const pnpmLogQ = pnpmLog.replace(/'/g, `'\\''`);
  const curlLogQ = curlLog.replace(/'/g, `'\\''`);
  writeExec(sys, 'pnpm', `printf 'SYSTEM %s\\n' "$*" >> '${pnpmLogQ}'`);
  writeExec(shimBin, 'pnpm', `printf 'SHIM %s\\n' "$*" >> '${pnpmLogQ}'`);
  writeExec(sys, 'curl', `printf 'curl %s\\n' "$*" >> '${curlLogQ}'; exit 0`);
  writeExec(sys, 'sha256sum', 'exit 0');
  const systemPath = writeSystemTools(join(shadowedShimDir, 'tools'));
  const result = runBootstrap({ home, cwd: repo, pathDir: sys, systemPath });
  const out = `${result.stderr}${result.stdout}`;
  const calls = readFileSync(pnpmLog, 'utf8');
  if (result.status === 0 || !/no packageManager/.test(out)) {
    err(
      `setup-cloud-environment.sh must refuse a persisted Corepack pnpm that is behind another pnpm (got ${result.status}: ${out})`,
    );
  }
  if (calls.trim() !== '' || readFileSync(curlLog, 'utf8').trim() !== '') {
    err(
      `setup-cloud-environment.sh must not run pnpm or download Safe Chain when that shadowed shim has no pin (got: ${calls}${readFileSync(curlLog, 'utf8')})`,
    );
  }
} finally {
  rmSync(shadowedShimDir, { recursive: true, force: true });
}

// The same shim reached through a symlinked PATH entry is still Corepack.
const linkedShimDir = mkdtempSync(join(tmpdir(), 'safe-chain-linked-shim-'));
try {
  const home = join(linkedShimDir, 'home');
  const repo = join(linkedShimDir, 'repo');
  const link = join(linkedShimDir, 'bin-link');
  const shimBin = join(home, '.safe-chain/bin');
  const pnpmLog = join(linkedShimDir, 'pnpm.log');
  mkdirSync(repo, { recursive: true });
  mkdirSync(shimBin, { recursive: true });
  writeFileSync(pnpmLog, '');
  writeFileSync(join(repo, 'pnpm-lock.yaml'), '');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'root' }));
  const git = (...args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  if (git('init', '-q').status !== 0 || git('add', '-A').status !== 0) {
    err('linked corepack shim fixture: git init failed');
  }
  writeLoggingTool(shimBin, 'pnpm', pnpmLog);
  symlinkSync(shimBin, link);
  writeFakeInstaller(link);
  const systemPath = writeSystemTools(join(linkedShimDir, 'tools'));
  const result = runBootstrap({ home, cwd: repo, pathDir: link, systemPath });
  const out = `${result.stderr}${result.stdout}`;
  const calls = readFileSync(pnpmLog, 'utf8');
  if (result.status === 0 || !/no packageManager/.test(out)) {
    err(
      `setup-cloud-environment.sh must refuse a Corepack pnpm reached through a symlinked PATH (got ${result.status}: ${out})`,
    );
  }
  if (calls.trim() !== '') {
    err(`setup-cloud-environment.sh must not run a symlinked Corepack pnpm before that refusal (got: ${calls})`);
  }
} finally {
  rmSync(linkedShimDir, { recursive: true, force: true });
}

const persistedShimPinnedDir = mkdtempSync(join(tmpdir(), 'safe-chain-persisted-shim-pinned-'));
try {
  const home = join(persistedShimPinnedDir, 'home');
  const repo = join(persistedShimPinnedDir, 'repo');
  const bin = join(home, '.safe-chain/bin');
  const pnpmLog = join(persistedShimPinnedDir, 'pnpm.log');
  mkdirSync(repo, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(pnpmLog, '');
  writeFileSync(join(repo, 'pnpm-lock.yaml'), '');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'root', packageManager: PNPM_PIN }));
  const git = (...args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  if (git('init', '-q').status !== 0 || git('add', '-A').status !== 0) {
    err('persisted corepack shim with pin fixture: git init failed');
  }
  writeLoggingTool(bin, 'pnpm', pnpmLog);
  writeFakeInstaller(bin);
  const result = runBootstrap({ home, cwd: repo, pathDir: bin });
  const out = `${result.stderr}${result.stdout}`;
  const calls = readFileSync(pnpmLog, 'utf8');
  if (result.status !== 0 || !calls.includes('safe-chain-verify') || !calls.includes('install --frozen-lockfile')) {
    err(
      `setup-cloud-environment.sh must keep using a persisted Corepack pnpm when a hashed pin applies (got ${result.status}: ${calls}${out})`,
    );
  }
  // COREPACK_ENABLE_PROJECT_SPEC=0 makes Corepack ignore that pin and run its default release.
  writeFileSync(pnpmLog, '');
  const ignored = runBootstrap({
    home,
    cwd: repo,
    pathDir: bin,
    extraEnv: { COREPACK_ENABLE_PROJECT_SPEC: '0' },
  });
  const ignoredOut = `${ignored.stderr}${ignored.stdout}`;
  if (ignored.status === 0 || !/COREPACK_ENABLE_PROJECT_SPEC=0/.test(ignoredOut)) {
    err(
      `setup-cloud-environment.sh must refuse a Corepack pnpm when COREPACK_ENABLE_PROJECT_SPEC=0 (got ${ignored.status}: ${ignoredOut})`,
    );
  }
  if (readFileSync(pnpmLog, 'utf8').trim() !== '') {
    err(
      `setup-cloud-environment.sh must not run a Corepack pnpm when COREPACK_ENABLE_PROJECT_SPEC=0 (got: ${readFileSync(pnpmLog, 'utf8')})`,
    );
  }
} finally {
  rmSync(persistedShimPinnedDir, { recursive: true, force: true });
}

// The same shim is the only pnpm, and ~/.safe-chain/bin is not on PATH yet. The bootstrap
// adds that directory to PATH and installs with the shim when a hashed pin applies.
const offPathShimDir = mkdtempSync(join(tmpdir(), 'safe-chain-off-path-shim-'));
try {
  const home = join(offPathShimDir, 'home');
  const repo = join(offPathShimDir, 'repo');
  const bin = join(offPathShimDir, 'bin');
  const shimBin = join(home, '.safe-chain/bin');
  const pnpmLog = join(offPathShimDir, 'pnpm.log');
  for (const d of [repo, bin, shimBin]) mkdirSync(d, { recursive: true });
  writeFileSync(pnpmLog, '');
  writeFileSync(join(repo, 'pnpm-lock.yaml'), '');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'root', packageManager: PNPM_PIN }));
  const git = (...args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  if (git('init', '-q').status !== 0 || git('add', '-A').status !== 0) {
    err('corepack shim off PATH fixture: git init failed');
  }
  writeLoggingTool(shimBin, 'pnpm', pnpmLog);
  writeFakeInstaller(bin);
  const systemPath = writeSystemTools(join(offPathShimDir, 'tools'));
  const result = runBootstrap({ home, cwd: repo, pathDir: bin, systemPath });
  const out = `${result.stderr}${result.stdout}`;
  const calls = readFileSync(pnpmLog, 'utf8');
  if (result.status !== 0 || !calls.includes('safe-chain-verify') || !calls.includes('install --frozen-lockfile')) {
    err(
      `setup-cloud-environment.sh must use a persisted Corepack pnpm that is not on PATH yet when a hashed pin applies (got ${result.status}: ${calls}${out})`,
    );
  }
} finally {
  rmSync(offPathShimDir, { recursive: true, force: true });
}

// A refusal must come before Corepack writes a pnpm into ~/.safe-chain/bin. Each case has a
// hashed pin and no pnpm, so only the named condition stops the bootstrap.
for (const [name, lockfile, extraEnv, message] of [
  ['a missing uv', 'api/uv.lock', {}, /uv is required/],
  ['COREPACK_ENABLE_PROJECT_SPEC=0', null, { COREPACK_ENABLE_PROJECT_SPEC: '0' }, /COREPACK_ENABLE_PROJECT_SPEC=0/],
]) {
  const refusalDir = mkdtempSync(join(tmpdir(), 'safe-chain-corepack-refusal-'));
  try {
    const home = join(refusalDir, 'home');
    const repo = join(refusalDir, 'repo');
    const bin = join(refusalDir, 'bin');
    const pnpmLog = join(refusalDir, 'pnpm.log');
    for (const d of [home, bin, join(repo, 'api')]) mkdirSync(d, { recursive: true });
    writeFileSync(pnpmLog, '');
    writeFileSync(join(repo, 'pnpm-lock.yaml'), '');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'root', packageManager: PNPM_PIN }));
    if (lockfile) writeFileSync(join(repo, lockfile), '');
    const git = (...args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    if (git('init', '-q').status !== 0 || git('add', '-A').status !== 0) {
      err('corepack refusal fixture: git init failed');
    }
    writeCorepackPnpm(bin, pnpmLog);
    writeFakeInstaller(bin);
    const systemPath = writeSystemTools(join(refusalDir, 'tools'));
    const result = runBootstrap({ home, cwd: repo, pathDir: bin, systemPath, extraEnv });
    const out = `${result.stderr}${result.stdout}`;
    if (result.status === 0 || !message.test(out)) {
      err(`setup-cloud-environment.sh must fail closed on ${name} in a Corepack repo (got ${result.status}: ${out})`);
    }
    if (existsSync(join(home, '.safe-chain/bin/pnpm')) || readFileSync(pnpmLog, 'utf8').trim() !== '') {
      err(
        `setup-cloud-environment.sh must refuse ${name} before Corepack installs or runs pnpm (got: ${readFileSync(pnpmLog, 'utf8')})`,
      );
    }
  } finally {
    rmSync(refusalDir, { recursive: true, force: true });
  }
}

// A pip-tools root has no lockfile the bootstrap can install from: it gets the shims and nothing else.
const requirementsDir = mkdtempSync(join(tmpdir(), 'safe-chain-requirements-'));
try {
  const home = join(requirementsDir, 'home');
  const bin = join(requirementsDir, 'bin');
  const log = join(requirementsDir, 'calls.log');
  mkdirSync(home, { recursive: true });
  mkdirSync(bin);
  writeFileSync(log, '');
  writeFileSync(join(requirementsDir, 'requirements.txt'), '');
  writeFakeInstaller(bin);
  writeLoggingTool(bin, 'pip', log);
  const result = runBootstrap({ home, cwd: requirementsDir, pathDir: bin });
  const calls = readFileSync(log, 'utf8');
  if (result.status !== 0 || /\binstall\b/.test(calls) || !calls.includes('safe-chain-verify')) {
    err(`setup-cloud-environment.sh must verify the shims and install nothing for a requirements-only root (got ${result.status}: ${calls}${result.stderr})`);
  }
} finally {
  rmSync(requirementsDir, { recursive: true, force: true });
}

const checkNpmjsPath = join(SKILL, 'scripts/check-npmjs.sh');
const checkNpmjs = readFileSync(checkNpmjsPath, 'utf8');
if (!/NEVER check this file into a target repo/.test(checkNpmjs)) {
  err('check-npmjs.sh must say it is never checked into a target repo');
}
if (!/Check-only/.test(checkNpmjs) || /never applies settings/.test(checkNpmjs) === false) {
  err('check-npmjs.sh must be check-only and must say it never applies settings');
}
if (!checkNpmjs.includes('UPSTREAM_REPO="jaredwray/agentic"')) {
  err('check-npmjs.sh must compare itself to jaredwray/agentic');
}
if (!checkNpmjs.includes('warning: this check-npmjs.sh is not the latest')) {
  err('check-npmjs.sh must warn when it is not the latest copy');
}
if (!/check_upstream_script/.test(checkNpmjs)) {
  err('check-npmjs.sh must call check_upstream_script');
}
if (!checkNpmjs.includes('createStagedPackage') || !checkNpmjs.includes('createPackage')) {
  err('check-npmjs.sh must require stage-only trusted publisher permissions');
}
if (/TOKEN="\$NPM_TOKEN"/.test(checkNpmjs) || /or set NPM_TOKEN/.test(checkNpmjs)) {
  err('check-npmjs.sh must not accept NPM_TOKEN as auth');
}
if (!checkNpmjs.includes('NPM_TOKEN is not allowed')) {
  err('check-npmjs.sh must reject NPM_TOKEN');
}
const checkNpmjsSyntax = spawnSync('bash', ['-n', checkNpmjsPath], { encoding: 'utf8' });
if (checkNpmjsSyntax.status !== 0) {
  err(`check-npmjs.sh failed bash -n: ${checkNpmjsSyntax.stderr || checkNpmjsSyntax.stdout}`);
}

if (!/check-npmjs\.sh/.test(skillMd) || !/never copy it into the target repo/i.test(skillMd)) {
  err('SKILL.md must tell the agent to run check-npmjs.sh and never copy it into the target repo');
}
if (!/NPM_TOKEN`? is not allowed/.test(skillMd)) {
  err('SKILL.md must say NPM_TOKEN is not allowed for check-npmjs.sh');
}
if (!/check-npmjs\.sh/.test(nodeRules) || !/Never copy or commit it into the/.test(nodeRules)) {
  err('ecosystems/node.md must document check-npmjs.sh and say it is never copied into the target');
}
if (!/createStagedPackage/.test(nodeRules) || !/legacy/.test(nodeRules)) {
  err('ecosystems/node.md must require createStagedPackage-only permissions and treat legacy configs as fail');
}
if (/or NPM_TOKEN/.test(nodeRules) || !/NPM_TOKEN is not allowed/.test(nodeRules)) {
  err('ecosystems/node.md must require npm login and must not offer NPM_TOKEN');
}

const checkNpmjsHelp = spawnSync('bash', [checkNpmjsPath, '--help'], { encoding: 'utf8' });
if (checkNpmjsHelp.status !== 0) {
  err(`check-npmjs.sh --help exited ${checkNpmjsHelp.status}`);
} else if (/warning:/.test(`${checkNpmjsHelp.stdout}${checkNpmjsHelp.stderr}`)) {
  err('check-npmjs.sh --help must not check upstream (would require network)');
} else if (!/Never check this file into a target repo/.test(checkNpmjsHelp.stdout)) {
  err('check-npmjs.sh --help must say it is never checked into a target repo');
} else if (/or NPM_TOKEN/.test(checkNpmjsHelp.stdout) || !/NPM_TOKEN is not allowed/.test(checkNpmjsHelp.stdout)) {
  err('check-npmjs.sh --help must require npm login and must not offer NPM_TOKEN');
}

const workflowSpace = spawnSync('bash', [checkNpmjsPath, '--workflow', 'foo bar'], { encoding: 'utf8' });
if (workflowSpace.status === 0 || !/must not contain spaces/.test(`${workflowSpace.stdout}${workflowSpace.stderr}`)) {
  err('check-npmjs.sh must reject --workflow names that contain spaces');
}
const workflowPath = spawnSync('bash', [checkNpmjsPath, '--workflow', '.github/workflows/release.yaml'], {
  encoding: 'utf8',
});
if (workflowPath.status === 0 || !/must be a filename/.test(`${workflowPath.stdout}${workflowPath.stderr}`)) {
  err('check-npmjs.sh must reject --workflow paths');
}
const repoAsPkg = spawnSync('bash', [checkNpmjsPath, 'owner/repo'], { encoding: 'utf8' });
if (repoAsPkg.status === 0 || !/looks like owner\/repo/.test(`${repoAsPkg.stdout}${repoAsPkg.stderr}`)) {
  err('check-npmjs.sh must reject owner/repo as a package name');
}

function writeCheckNpmjsCurl(dir, { mode, scriptPath, callLog }) {
  const escapedScript = scriptPath.replace(/'/g, `'\\''`);
  const escapedLog = callLog.replace(/'/g, `'\\''`);
  writeFileSync(
    join(dir, 'curl'),
    `#!/bin/sh
printf '%s\\n' "$*" >> '${escapedLog}'
out=""
prev=""
url=""
for a in "$@"; do
  if [ "$prev" = "-o" ]; then out=$a; fi
  case "$a" in
    http*) url=$a ;;
  esac
  prev=$a
done
args="$*"
if printf '%s' "$args" | grep -q 'application/vnd.github.raw'; then
  if [ "${mode}" = stale ]; then
    printf 'not-the-real-check-npmjs.sh\\n' > "$out"
    exit 0
  fi
  if [ "${mode}" = offline ]; then
    exit 1
  fi
  if [ -n "$out" ]; then cat '${escapedScript}' > "$out"; else cat '${escapedScript}'; fi
  exit 0
fi
code=200
body='{}'
case "$url" in
  */-/package/keyv/trust|*/-/package/@scope%2Fpkg/trust)
    if [ "${mode}" = publish ]; then
      body='[{"id":"abc","type":"github","claims":{"repository":"owner/test","workflow_ref":{"file":"release.yaml"}},"permissions":["createPackage"]}]'
    elif [ "${mode}" = legacy ]; then
      body='[{"id":"abc","type":"github","claims":{"repository":"owner/test","workflow_ref":{"file":"release.yaml"}}}]'
    else
      body='[{"id":"abc","type":"github","claims":{"repository":"owner/test","workflow_ref":{"file":"release.yaml"}},"permissions":["createStagedPackage"]}]'
    fi
    ;;
  */-/package/keyv/access|*/-/package/@scope%2Fpkg/access)
    if [ "${mode}" = mfa ]; then
      body='{"publish_requires_tfa":true,"automation_token_overrides_tfa":false}'
      code=200
    else
      body='{"code":"MethodNotAllowedError"}'
      code=405
    fi
    ;;
  */-/package/keyv/visibility|*/-/package/@scope%2Fpkg/visibility)
    body='{"public":true}'
    ;;
  */keyv|*/@scope%2Fpkg)
    body='{"repository":{"type":"git","url":"git+https://github.com/owner/test.git"}}'
    ;;
  *)
    body='{}'
    code=404
    ;;
esac
if [ -n "$out" ]; then
  printf '%s' "$body" > "$out"
  printf '%s' "$code"
else
  printf '%s' "$body"
fi
exit 0
`,
    { mode: 0o755 },
  );
}

function writeCheckNpmjsNpm(dir, { token = 'npm_session_test' } = {}) {
  writeFileSync(
    join(dir, 'npm'),
    `#!/bin/sh
if [ "$1" = "config" ] && [ "$2" = "get" ]; then
  printf '%s\\n' '${token}'
  exit 0
fi
exit 1
`,
    { mode: 0o755 },
  );
}

const npmjsDir = mkdtempSync(join(tmpdir(), 'check-npmjs-'));
try {
  const env = { PATH: `${npmjsDir}:${process.env.PATH}`, LANG: 'C', HOME: npmjsDir };
  const run = (args, extraEnv = {}) =>
    spawnSync('bash', [checkNpmjsPath, ...args], {
      encoding: 'utf8',
      env: { ...env, ...extraEnv },
    });
  writeCheckNpmjsNpm(npmjsDir);
  writeCheckNpmjsCurl(npmjsDir, {
    mode: 'pass',
    scriptPath: checkNpmjsPath,
    callLog: join(npmjsDir, 'pass.log'),
  });

  const tokenRun = run(['keyv', '--repo', 'owner/test', '--workflow', 'release.yaml'], {
    NPM_TOKEN: 'npm_test',
  });
  const tokenOut = `${tokenRun.stdout}${tokenRun.stderr}`;
  if (tokenRun.status === 0 || !/NPM_TOKEN is not allowed/.test(tokenOut)) {
    err(`check-npmjs.sh must reject NPM_TOKEN (got ${tokenRun.status}: ${tokenOut})`);
  }

  writeCheckNpmjsNpm(npmjsDir, { token: 'undefined' });
  const noLoginRun = run(['keyv', '--repo', 'owner/test', '--workflow', 'release.yaml']);
  const noLoginOut = `${noLoginRun.stdout}${noLoginRun.stderr}`;
  if (noLoginRun.status === 0 || !/no npm login session/.test(noLoginOut)) {
    err(`check-npmjs.sh must fail without an npm login session (got ${noLoginRun.status}: ${noLoginOut})`);
  }
  writeCheckNpmjsNpm(npmjsDir);

  const passRun = run(['keyv', '--repo', 'owner/test', '--workflow', 'release.yaml']);
  const passOut = `${passRun.stdout}${passRun.stderr}`;
  if (passRun.status !== 0) {
    err(`check-npmjs.sh stage-only config must pass (got ${passRun.status}: ${passOut})`);
  } else if (!/stage-only/.test(passOut) || !/skipped: registry has no GET/.test(passOut)) {
    err(`check-npmjs.sh pass output missing stage-only pass or MFA skip (got: ${passOut})`);
  }

  writeCheckNpmjsCurl(npmjsDir, {
    mode: 'publish',
    scriptPath: checkNpmjsPath,
    callLog: join(npmjsDir, 'publish.log'),
  });
  const publishRun = run(['keyv', '--repo', 'owner/test', '--workflow', 'release.yaml']);
  const publishOut = `${publishRun.stdout}${publishRun.stderr}`;
  if (publishRun.status === 0 || !/createPackage/.test(publishOut)) {
    err(`check-npmjs.sh must fail when trusted publisher can npm publish (got: ${publishOut})`);
  }

  writeCheckNpmjsCurl(npmjsDir, {
    mode: 'legacy',
    scriptPath: checkNpmjsPath,
    callLog: join(npmjsDir, 'legacy.log'),
  });
  const legacyRun = run(['keyv', '--repo', 'owner/test', '--workflow', 'release.yaml']);
  const legacyOut = `${legacyRun.stdout}${legacyRun.stderr}`;
  if (legacyRun.status === 0 || !/legacy/.test(legacyOut)) {
    err(`check-npmjs.sh must fail a trusted publisher with no permissions field (got: ${legacyOut})`);
  }

  writeCheckNpmjsCurl(npmjsDir, {
    mode: 'mfa',
    scriptPath: checkNpmjsPath,
    callLog: join(npmjsDir, 'mfa.log'),
  });
  const mfaRun = run(['keyv', '--repo', 'owner/test', '--workflow', 'release.yaml']);
  const mfaOut = `${mfaRun.stdout}${mfaRun.stderr}`;
  if (mfaRun.status !== 0 || !/requires 2FA and disallows tokens/.test(mfaOut)) {
    err(`check-npmjs.sh must pass when publishing access fields are readable (got: ${mfaOut})`);
  }

  writeCheckNpmjsCurl(npmjsDir, {
    mode: 'pass',
    scriptPath: checkNpmjsPath,
    callLog: join(npmjsDir, 'scoped.log'),
  });
  const scopedRun = run(['@scope/pkg', '--repo', 'owner/test', '--workflow', 'release.yaml']);
  const scopedCalls = readFileSync(join(npmjsDir, 'scoped.log'), 'utf8');
  if (scopedRun.status !== 0) {
    err(`check-npmjs.sh scoped package must pass (got: ${scopedRun.stdout}${scopedRun.stderr})`);
  } else if (!scopedCalls.includes('/-/package/@scope%2Fpkg/trust')) {
    err(`check-npmjs.sh must encode scoped names as @scope%2Fpkg (got: ${scopedCalls})`);
  }

  writeCheckNpmjsCurl(npmjsDir, {
    mode: 'stale',
    scriptPath: checkNpmjsPath,
    callLog: join(npmjsDir, 'stale.log'),
  });
  const staleRun = run(['keyv', '--repo', 'owner/test', '--workflow', 'release.yaml']);
  const staleOut = `${staleRun.stdout}${staleRun.stderr}`;
  if (!/not the latest from jaredwray\/agentic/.test(staleOut)) {
    err(`check-npmjs.sh must warn when it differs from upstream (got: ${staleOut})`);
  }

  writeCheckNpmjsCurl(npmjsDir, {
    mode: 'offline',
    scriptPath: checkNpmjsPath,
    callLog: join(npmjsDir, 'offline.log'),
  });
  const offlineRun = run(['keyv', '--repo', 'owner/test', '--workflow', 'release.yaml']);
  const offlineOut = `${offlineRun.stdout}${offlineRun.stderr}`;
  if (!/could not verify this check-npmjs\.sh is the latest/.test(offlineOut)) {
    err(`check-npmjs.sh must warn and continue when upstream is unreachable (got: ${offlineOut})`);
  }
  if (/not the latest from jaredwray\/agentic/.test(offlineOut)) {
    err(`check-npmjs.sh must not claim it is stale when upstream could not be fetched (got: ${offlineOut})`);
  }

  writeFileSync(
    join(npmjsDir, 'package.json'),
    JSON.stringify({ name: 'site', private: true, version: '1.0.0' }),
  );
  writeCheckNpmjsCurl(npmjsDir, {
    mode: 'pass',
    scriptPath: checkNpmjsPath,
    callLog: join(npmjsDir, 'empty.log'),
  });
  const emptyRun = spawnSync('bash', [checkNpmjsPath], {
    encoding: 'utf8',
    cwd: npmjsDir,
    env: { PATH: `${npmjsDir}:${process.env.PATH}`, LANG: 'C', HOME: npmjsDir },
  });
  const emptyOut = `${emptyRun.stdout}${emptyRun.stderr}`;
  if (emptyRun.status !== 0 || !/No publishable packages/.test(emptyOut)) {
    err(`check-npmjs.sh must skip when the checkout has no publishable packages (got: ${emptyOut})`);
  }
} finally {
  rmSync(npmjsDir, { recursive: true, force: true });
}

// pr-access.sh against a gh stub that serves JSON fixtures and applies --jq with the real jq.
const prAccessPath = join(SKILL, 'scripts/pr-access.sh');
const prAccessDir = mkdtempSync(join(tmpdir(), 'pr-access-'));
try {
  const callLog = join(prAccessDir, 'calls.log');
  writeFileSync(
    join(prAccessDir, 'gh'),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> '${callLog}'
jq=""; path=""; prev=""; file=get
for a in "$@"; do
  [[ "$prev" == "--jq" ]] && jq=$a
  case "$a" in
    PATCH) file=patch ;;
    users/*|repos/*) path=\${a%%[?]*} ;;
  esac
  prev=$a
done
fixture="${prAccessDir}/$file-$(tr / - <<<"$path").json"
[[ -f "$fixture" ]] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
jq -r "$jq" "$fixture"
`,
    { mode: 0o755 },
  );
  const fixture = (name, value) => writeFileSync(join(prAccessDir, `${name}.json`), JSON.stringify(value));
  const repo = (name, extra = {}) => ({
    full_name: `acme/${name}`,
    private: false,
    archived: false,
    has_pull_requests: true,
    pull_request_creation_policy: 'all',
    permissions: { admin: true },
    ...extra,
  });
  const restricted = { pull_request_creation_policy: 'collaborators_only' };
  const run = (...args) => {
    writeFileSync(callLog, '');
    const r = spawnSync('bash', [prAccessPath, ...args], {
      encoding: 'utf8',
      env: { PATH: `${prAccessDir}:${process.env.PATH}`, LANG: 'C', HOME: prAccessDir },
    });
    return { status: r.status, out: `${r.stdout}${r.stderr}`, calls: readFileSync(callLog, 'utf8') };
  };
  const expect = (label, r, status, pattern, patched) => {
    if (r.status !== status || !pattern.test(r.out) || r.calls.includes('PATCH') !== patched) {
      err(`pr-access.sh ${label} (got ${r.status}: ${r.out}; calls: ${r.calls})`);
    }
  };

  fixture('get-users-acme-repos', [
    repo('open'),
    repo('closed', restricted),
    repo('old', { archived: true }),
    repo('no-prs', { has_pull_requests: false }),
    repo('odd', { pull_request_creation_policy: undefined }),
  ]);
  fixture('get-users-empty-repos', []);
  const list = run('list', 'acme');
  for (const row of [
    /^YES +anyone +acme\/open$/m,
    /^no +collaborators only +acme\/closed$/m,
    /^no +archived +acme\/old$/m,
    /^no +pull requests off +acme\/no-prs$/m,
    /^unknown +policy not returned +acme\/odd$/m,
    /^5 public repos: 1 allow outside pull requests, 3 do not, 1 unknown$/m,
  ]) {
    expect(`list must print ${row}`, list, 0, row, false);
  }
  if (!list.calls.includes('--paginate')) err('pr-access.sh list must read every page');
  expect('list must handle an owner with no public repos', run('list', 'empty'), 0, /No public repositories/, false);
  expect('list must fail on an unknown owner', run('list', 'nobody'), 1, /cannot list/, false);

  fixture('get-repos-acme-open', repo('open'));
  fixture('patch-repos-acme-open', repo('open', restricted));
  const applied = run('restrict', 'acme/open');
  expect('restrict must apply the policy', applied, 0, /now collaborators only/, true);
  if (!applied.calls.includes('-f pull_request_creation_policy=collaborators_only')) {
    err(`pr-access.sh restrict must send collaborators_only (got: ${applied.calls})`);
  }
  fixture('patch-repos-acme-open', repo('open'));
  expect('restrict must fail when GitHub ignores the policy', run('restrict', 'acme/open'), 1, /did not apply/, true);

  fixture('get-repos-acme-closed', repo('closed', restricted));
  expect('restrict must be a no-op when already set', run('restrict', 'acme/closed'), 0, /already/, false);
  fixture('get-repos-acme-secret', repo('secret', { private: true }));
  expect('restrict must refuse a private repo', run('restrict', 'acme/secret'), 1, /not public/, false);
  fixture('get-repos-acme-old', repo('old', { archived: true }));
  expect('restrict must refuse an archived repo', run('restrict', 'acme/old'), 1, /archived/, false);
  fixture('get-repos-acme-theirs', repo('theirs', { permissions: { admin: false } }));
  expect('restrict must require admin', run('restrict', 'acme/theirs'), 1, /not an admin/, false);

  expect('restrict must reject an owner', run('restrict', 'acme'), 1, /takes owner\/repo/, false);
  expect('list must reject owner/repo', run('list', 'acme/open'), 1, /takes a user or org/, false);
  expect('must print usage without arguments', run(), 1, /^Usage:/, false);
  expect('--help must print usage', run('--help'), 0, /^Usage:/, false);
} finally {
  rmSync(prAccessDir, { recursive: true, force: true });
}

if (errors.length) {
  console.error(`\n❌ ${errors.length} error(s):`);
  for (const e of errors) console.error(`   - ${e}`);
  process.exit(1);
}

console.log('Safe Chain cloud-bootstrap templates and script checks passed.');
