#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workflowsDir = join(projectRoot, '.github', 'workflows');
const setupAction = './.github/actions/setup-tauri-linux';
const bumpWorkflow = '.github/workflows/bump-and-tag.yml';
const releaseWorkflow = '.github/workflows/release.yml';
const tarpaulinConfig = 'log-analyzer/src-tauri/tarpaulin.toml';
const prepareReleaseScript = 'scripts/prepare-release.mjs';
const maxRustCoverageFailUnder = 15;
const verifyRemote = process.argv.includes('--verify-remote');
const errors = [];
const remoteRefs = new Map();
const remoteQueryAttempts = 3;

const workflowFiles = readdirSync(workflowsDir)
  .filter(name => name.endsWith('.yml') || name.endsWith('.yaml'))
  .sort();

function addError(file, message) {
  errors.push(`${file}: ${message}`);
}

function sleep(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)), 0, 0, milliseconds);
}

function queryRemoteRefs(repository) {
  let lastError;

  for (let attempt = 1; attempt <= remoteQueryAttempts; attempt += 1) {
    try {
      return execFileSync('git', ['ls-remote', `https://github.com/${repository}.git`], {
        encoding: 'utf8',
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30_000
      });
    } catch (error) {
      lastError = error;
      if (attempt < remoteQueryAttempts) {
        sleep(attempt * 1_000);
      }
    }
  }

  throw lastError;
}

function jobBlocks(source) {
  const lines = source.split(/\r?\n/);
  const jobsLine = lines.findIndex(line => line === 'jobs:');
  if (jobsLine === -1) {
    return [];
  }

  const blocks = [];
  for (let index = jobsLine + 1; index < lines.length; index += 1) {
    const match = lines[index].match(/^  ([A-Za-z0-9_-]+):\s*$/);
    if (!match) {
      continue;
    }

    const start = index;
    let end = lines.length;
    for (let next = index + 1; next < lines.length; next += 1) {
      if (/^  [A-Za-z0-9_-]+:\s*$/.test(lines[next])) {
        end = next;
        break;
      }
    }
    blocks.push({ name: match[1], text: lines.slice(start, end).join('\n') });
    index = end - 1;
  }
  return blocks;
}

for (const file of workflowFiles) {
  const relativeFile = `.github/workflows/${file}`;
  const source = readFileSync(join(workflowsDir, file), 'utf8');

  if (source.includes('\t')) {
    addError(relativeFile, 'YAML must not contain tab indentation');
  }

  for (const match of source.matchAll(/^\s*uses:\s*([^\s#]+)\s*$/gm)) {
    const action = match[1];
    if (action.startsWith('./')) {
      continue;
    }

    const separator = action.lastIndexOf('@');
    if (separator === -1) {
      addError(relativeFile, `action is missing a ref: ${action}`);
      continue;
    }

    const actionPath = action.slice(0, separator);
    const ref = action.slice(separator + 1);
    if (!/^[0-9a-f]{40}$/.test(ref)) {
      addError(relativeFile, `action must use a full commit SHA: ${action}`);
      continue;
    }

    const repository = actionPath.split('/').slice(0, 2).join('/');
    if (!remoteRefs.has(repository)) {
      remoteRefs.set(repository, new Set());
    }
    remoteRefs.get(repository).add(ref);
  }

  if (source.includes('libwebkit2gtk-4.1-dev')) {
    addError(relativeFile, `native dependencies must be defined only in ${setupAction}`);
  }

  for (const job of jobBlocks(source)) {
    const targetsUbuntu = /runs-on:\s*ubuntu-[^\s]+/.test(job.text) || /-\s*os:\s*ubuntu-[^\s]+/.test(job.text);
    const buildsTauri = /\bcargo\s+(build|check|clippy|test|tarpaulin)\b/.test(job.text) || /\bnpm\s+run\s+tauri\s+build\b/.test(job.text) || /uses:\s*tauri-apps\/tauri-action@/.test(job.text);

    if (targetsUbuntu && buildsTauri && !job.text.includes(`uses: ${setupAction}`)) {
      addError(relativeFile, `job "${job.name}" builds Rust/Tauri on Ubuntu without ${setupAction}`);
    }
  }
}

const bumpWorkflowSource = readFileSync(join(projectRoot, bumpWorkflow), 'utf8');
if (!/^\s*actions:\s*write\s*(?:#.*)?$/m.test(bumpWorkflowSource)) {
  addError(bumpWorkflow, 'release dispatch requires job permissions.actions: write');
}
if (bumpWorkflowSource.includes('git commit') || bumpWorkflowSource.includes('HEAD:main')) {
  addError(bumpWorkflow, 'continuous releases must tag the CI-validated SHA without creating an unvalidated version commit');
}
if (!bumpWorkflowSource.includes('github.event.workflow_run.head_sha')) {
  addError(bumpWorkflow, 'continuous release tags must be derived from workflow_run.head_sha');
}
if (!bumpWorkflowSource.includes('cancel-in-progress: false')) {
  addError(bumpWorkflow, 'the continuous release train must not discard validated main commits');
}
if (!bumpWorkflowSource.includes('--ref "${TAG}"')) {
  addError(bumpWorkflow, 'release dispatch must use the tagged workflow definition instead of mutable main');
}

const releaseWorkflowSource = readFileSync(join(projectRoot, releaseWorkflow), 'utf8');
for (const required of [
  'releaseId: ${{ needs.prepare.outputs.release_id }}',
  'releaseDraft: true',
  'release-manifest.json',
  'SHA256SUMS',
  'ubuntu-24.04-arm',
  'windows-11-arm',
  'source_sha: ${{ steps.source.outputs.sha }}'
]) {
  if (!releaseWorkflowSource.includes(required)) {
    addError(releaseWorkflow, `hardened release invariant is missing: ${required}`);
  }
}

const ciWorkflowSource = readFileSync(join(projectRoot, '.github/workflows/ci.yml'), 'utf8');
if (!ciWorkflowSource.includes('name: CI Gate')) {
  addError('.github/workflows/ci.yml', 'required checks must converge on a stable CI Gate job');
}
if (!ciWorkflowSource.includes("cancel-in-progress: ${{ github.event_name == 'pull_request' }}")) {
  addError('.github/workflows/ci.yml', 'main CI runs must not be cancelled because every validated commit requires a release');
}
for (const command of ['cargo fetch --locked', 'cargo clippy --locked', 'cargo test --locked']) {
  if (!ciWorkflowSource.includes(command)) {
    addError('.github/workflows/ci.yml', `dependency resolution invariant is missing: ${command}`);
  }
}

const docsWorkflowSource = readFileSync(join(projectRoot, '.github/workflows/docs-pages.yml'), 'utf8');
if (!docsWorkflowSource.includes("vars.ENABLE_PAGES == 'true'")) {
  addError('.github/workflows/docs-pages.yml', 'Pages deployment must be explicitly enabled without blocking documentation validation');
}
if (!docsWorkflowSource.includes('name: Validate documentation')) {
  addError('.github/workflows/docs-pages.yml', 'documentation validation must remain an independent required signal');
}

const prValidationSource = readFileSync(join(projectRoot, '.github/workflows/pr-validation.yml'), 'utf8');
const dependencyReviewJob = jobBlocks(prValidationSource).find(job => job.name === 'dependency-review');
if (dependencyReviewJob && !dependencyReviewJob.text.includes("vars.ENABLE_DEPENDENCY_REVIEW == 'true'")) {
  addError('.github/workflows/pr-validation.yml', "Dependency Review must be explicitly enabled via vars.ENABLE_DEPENDENCY_REVIEW == 'true' without blocking PR validation when Dependency graph is disabled");
}

const tarpaulinSource = readFileSync(join(projectRoot, tarpaulinConfig), 'utf8');
if (/^\s*features\s*=\s*["']all["']\s*$/m.test(tarpaulinSource)) {
  addError(tarpaulinConfig, 'use all-features = true, not features = "all"');
}
if (!/^\s*all-features\s*=\s*true\s*$/m.test(tarpaulinSource)) {
  addError(tarpaulinConfig, 'coverage must run with all Cargo features enabled');
}
const failUnderMatch = tarpaulinSource.match(/^\s*fail-under\s*=\s*(\d+)\s*$/m);
if (!failUnderMatch) {
  addError(tarpaulinConfig, 'coverage must define fail-under');
} else if (Number(failUnderMatch[1]) > maxRustCoverageFailUnder) {
  addError(tarpaulinConfig, `fail-under must not exceed the current Linux tarpaulin baseline (${maxRustCoverageFailUnder}%)`);
}

const prepareReleaseSource = readFileSync(join(projectRoot, prepareReleaseScript), 'utf8');
if (!prepareReleaseSource.includes("['update', '--workspace']")) {
  addError(prepareReleaseScript, 'release apply must refresh Cargo.lock with cargo update --workspace');
}
if (prepareReleaseSource.includes('--offline')) {
  addError(prepareReleaseScript, 'release apply must not use cargo --offline on fresh GitHub runners');
}
if (prepareReleaseSource.includes("'metadata', '--format-version', '1', '--no-deps'")) {
  addError(prepareReleaseScript, 'cargo metadata --no-deps does not refresh workspace versions in Cargo.lock');
}

if (verifyRemote && errors.length === 0) {
  for (const [repository, refs] of [...remoteRefs].sort()) {
    let output;
    try {
      output = queryRemoteRefs(repository);
    } catch {
      addError(repository, `unable to query remote refs after ${remoteQueryAttempts} attempts`);
      continue;
    }

    const advertisedShas = new Set(
      output
        .split(/\r?\n/)
        .filter(Boolean)
        .map(line => line.split(/\s+/)[0])
    );
    for (const ref of refs) {
      if (!advertisedShas.has(ref)) {
        addError(repository, `pinned SHA is not advertised by the remote: ${ref}`);
      }
    }
  }
}

if (errors.length > 0) {
  console.error('CI workflow validation failed:');
  for (const error of errors) {
    console.error(`- ${error}`);
  }
  process.exit(1);
}

console.log(`CI workflow validation passed (${workflowFiles.length} workflows, ${remoteRefs.size} action repositories${verifyRemote ? ', remote refs verified' : ''}).`);
