import { appendFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chooseAccount, collectManagedPool } from './pool.mjs';

try {
  const mode = process.env.PULLFROG_POOL_MODE || 'select';
  if (!['select', 'report'].includes(mode))
    throw Error('Expected select or report mode.');
  const { report, credentials } = await collectManagedPool(process.env, {
    mode,
    log: console.log,
    mask(value) {
      process.stdout.write(
        '::add-mask::' +
          value
            .replaceAll('%', '%25')
            .replaceAll('\r', '%0D')
            .replaceAll('\n', '%0A') +
          '\n'
      );
    },
  });
  const path = join(
    process.env.RUNNER_TEMP,
    'pullfrog-opencode-usage-' + process.env.GITHUB_RUN_ID + '.json'
  );
  await writeFile(path, JSON.stringify(report, null, 2) + '\n');
  await appendFile(process.env.GITHUB_OUTPUT, 'report-path=' + path + '\n');
  if (mode === 'report' && process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(
      process.env.GITHUB_STEP_SUMMARY,
      '### OpenCode account quotas\n\n' +
        report.accounts
          .map(
            (account) =>
              '- `' +
              account.name +
              '` — ' +
              (account.duplicate
                ? 'duplicate credential excluded'
                : account.usage
                  ? Object.entries(account.usage)
                      .map(
                        ([window, meter]) =>
                          window +
                          ': ' +
                          meter.percent +
                          '% (' +
                          meter.status +
                          ')'
                      )
                      .join(', ')
                  : account.error || 'HTTP ' + account.status)
          )
          .join('\n') +
        '\n'
    );
  }
  if (mode === 'select') {
    const account = chooseAccount(
      report.accounts,
      process.env.GITHUB_REPOSITORY +
        ':' +
        process.env.GITHUB_RUN_ID +
        ':' +
        process.env.GITHUB_RUN_ATTEMPT
    );
    const key = credentials.get(account.name);
    if (!key || /[\r\n\x00-\x1f\x7f]/.test(key))
      throw Error('Selected credential is not a single-line API key.');
    // Masked same-job step output, following the native installation-token
    // action's pattern. Never promote this to a cross-job workflow output.
    await appendFile(
      process.env.GITHUB_OUTPUT,
      'api-key=' + key + '\naccount=' + account.name + '\n'
    );
    if (process.env.GITHUB_STEP_SUMMARY)
      await appendFile(
        process.env.GITHUB_STEP_SUMMARY,
        '- OpenCode account — `' + account.name + '` (Pullfrog-managed)\n'
      );
    console.log('Using Pullfrog-managed credential ' + account.name);
  } else {
    console.log(JSON.stringify(report));
    if (!report.quotaReadProved)
      throw Error('No valid OpenCode quota response was available.');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
