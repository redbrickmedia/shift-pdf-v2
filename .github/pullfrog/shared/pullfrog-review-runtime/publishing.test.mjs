import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  authenticatedGitEnv,
  addNativeReviewInstructions,
  reviewInstruction,
  reviewPolicy,
  selectReviewers,
  writeReviewConfig,
} from './publish-config.mjs';

test('the review instruction gives the lead explicit progress checklist checkpoints', () => {
  const sha = (character) => character.repeat(40);
  const snapshot = {
    number: 7,
    runId: 42,
    baseRef: 'main',
    head: sha('a'),
    base: sha('b'),
    mergeBase: sha('c'),
  };
  const instruction = reviewInstruction(
    snapshot,
    ['ui'],
    ['Repository guidance.']
  );
  assert.match(
    instruction,
    /Keep the progress checklist current with OpenCode's `todowrite` tool\./
  );
  assert.match(instruction, /Create it after confirming the review target\./);
  assert.match(
    instruction,
    /Then call `todowrite` again at each of these points, marking the finished item completed and the next one in progress:/
  );
  assert.match(instruction, /after reading the full diff/);
  assert.match(
    instruction,
    /immediately before dispatching specialist reviewers, if any/
  );
  assert.match(instruction, /immediately after they all return/);
  assert.match(instruction, /before drafting the review/);
  assert.match(instruction, /after GitHub accepts the review/);
  assert.match(instruction, /Do not save these updates for the end\./);
  assert.match(
    instruction,
    /During a long investigation, also update it as meaningful steps finish\./
  );
  assert.match(
    instruction,
    /^Review only PR #7 on its exact checked-out head a{40}\./
  );
  assert.match(instruction, /Required specialist reviewers: ui\./);
  assert.ok(instruction.endsWith('\n\nRepository guidance.'));
});

test('specialist selection uses directory boundaries and rejects unsafe source paths', () => {
  const frontend = { name: 'ui', file: '.agents/ui.md', paths: ['src/ui'] };
  const backend = {
    name: 'service',
    file: '.agents/api.md',
    paths: ['src/api'],
  };
  assert.deepEqual(
    selectReviewers(
      [frontend, backend],
      ['src/ui/component.ts', 'src/apis/other.ts']
    ),
    [frontend]
  );
  assert.deepEqual(selectReviewers([frontend, backend], ['README.md']), []);
  assert.throws(
    () =>
      selectReviewers(
        [{ ...frontend, file: '../unsafe.md' }],
        ['src/ui/component.ts']
      ),
    /Invalid/
  );
});

test('instruction and review policy changes are reviewed and OpenCode configuration changes are skipped', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pullfrog-review-policy-'));
  const cwd = process.cwd();
  t.after(async () => {
    process.chdir(cwd);
    await rm(dir, { recursive: true, force: true });
  });
  const commit = async (path, content) => {
    await mkdir(join(dir, path, '..'), { recursive: true });
    await writeFile(join(dir, path), content);
    const git = (...args) =>
      execFileSync(
        'git',
        [
          '-c',
          'user.name=test',
          '-c',
          'user.email=test@example.invalid',
          ...args,
        ],
        { cwd: dir, encoding: 'utf8' }
      ).trim();
    git('add', '--all');
    git('commit', '--quiet', '--message', path);
    return git('rev-parse', 'HEAD');
  };
  execFileSync('git', ['init', '--quiet'], { cwd: dir });
  const trusted = await commit('AGENTS.md', 'Trusted guidance.\n');
  const instructions = await commit('AGENTS.md', 'Changed guidance.\n');
  const policy = await commit(
    '.github/pullfrog/reviewers.json',
    '{ "guidance": [] }\n'
  );
  const plugin = await commit(
    '.opencode/plugins/plugin.js',
    'export default {};\n'
  );
  process.chdir(dir);

  for (const head of [instructions, policy]) {
    assert.deepEqual(
      reviewPolicy({ trusted, snapshot: { mergeBase: trusted, head } }),
      { guidance: ['Trusted guidance.\n'], reviewers: [] }
    );
  }
  assert.equal(
    reviewPolicy({ trusted, snapshot: { mergeBase: trusted, head: plugin } }),
    undefined
  );
});

test('generated review configuration is exclusive and leaves an existing config intact', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pullfrog-review-config-'));
  const path = join(dir, 'opencode.json');
  t.after(async () => {
    await rm(path, { force: true });
    await rmdir(dir);
  });
  const config = { plugins: ['.git/shift-pullfrog-runtime/review-output'] };
  await writeReviewConfig(path, config);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), config);
  await assert.rejects(
    () => writeReviewConfig(path, {}),
    /existing file was preserved/
  );
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), config);
});

test('automatic and manual reviews receive trusted guidance without changing the native request', () => {
  const payload = {
    '~pullfrog': true,
    event: { trigger: 'pull_request_synchronize', before_sha: 'a'.repeat(40) },
    progressComment: { id: 42 },
    checkRun: { id: 43 },
    baseInstructions: 'Organization guidance.',
    eventInstructions: 'Incrementally re-review this PR.',
  };
  const instruction = 'Review commit abc using the repository specialist.';
  for (const prompt of ['', '@pullfrog review these changes']) {
    const request = { ...payload, prompt };
    assert.deepEqual(addNativeReviewInstructions(request, instruction), {
      ...request,
      baseInstructions: 'Organization guidance.\n\n' + instruction,
    });
  }
});

test('trusted Git reads retain scoped authentication for lazy comparison-blob fetches', () => {
  const env = { GH_TOKEN: 'fixture-token', PATH: 'fixture-path' };
  const scoped = authenticatedGitEnv(env);
  assert.equal(scoped.GIT_CONFIG_KEY_0, 'http.https://github.com/.extraheader');
  assert.equal(
    Buffer.from(
      scoped.GIT_CONFIG_VALUE_0.slice('AUTHORIZATION: basic '.length),
      'base64'
    ).toString(),
    'x-access-token:fixture-token'
  );
  assert.equal(scoped.PATH, env.PATH);
  assert.equal(env.GIT_CONFIG_VALUE_0, undefined);
  const noToken = { PATH: 'fixture-path' };
  assert.equal(authenticatedGitEnv(noToken), noToken);
});
