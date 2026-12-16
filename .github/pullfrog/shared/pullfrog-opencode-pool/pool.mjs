import { createHash } from 'node:crypto';
import { setTimeout as sleepFor } from 'node:timers/promises';

const ROLLING_RESERVE_PERCENT = 95;
const WEEKLY_RESERVE_PERCENT = 98;
const USAGE_RETRY_DELAYS_MS = [1_000, 2_000, 4_000];
const POOL_RETRY_DELAYS_MS = [15_000, 30_000, 60_000];

export const isPoolName = (name) => /^OPENCODE_API_KEY_[1-9]\d*$/.test(name);
const object = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function parseUsage(value) {
  const usage = {};
  for (const window of ['rolling', 'weekly', 'monthly']) {
    const meter = value?.usage?.[window];
    const timestamp =
      typeof meter?.resetsAt === 'string' ? Date.parse(meter.resetsAt) : NaN;
    if (
      !object(meter) ||
      !['ok', 'rate-limited'].includes(meter.status) ||
      !Number.isInteger(meter.percent) ||
      meter.percent < 0 ||
      meter.percent > 100 ||
      !Number.isFinite(timestamp)
    ) {
      throw Error('Invalid usage meters.');
    }
    usage[window] = {
      status: meter.status,
      percent: meter.percent,
      resetsAt: new Date(timestamp).toISOString(),
    };
  }
  return usage;
}

function exclusionReason(account) {
  if (account.duplicate) return 'duplicate credential';
  if (account.error) return account.error;
  if (account.status !== 200) return 'HTTP ' + account.status;
  if (!account.usage) return 'invalid usage response';
  for (const [window, meter] of Object.entries(account.usage)) {
    if (meter.status !== 'ok') return window + ' rate-limited';
    if (meter.percent >= 100) return window + ' 100%';
  }
}

export function chooseAccount(accounts, seed) {
  const usable = accounts.filter((account) => !exclusionReason(account));
  if (!usable.length)
    throw Error(
      'No usable OpenCode Go account. Check the quota report or update Pullfrog organization secrets.'
    );
  const preferred = usable.filter(
    ({ usage }) =>
      usage.rolling?.percent < ROLLING_RESERVE_PERCENT &&
      usage.weekly?.percent < WEEKLY_RESERVE_PERCENT
  );
  const pool = preferred.length ? preferred : usable;
  // Prefer a healthier bottleneck, with stable per-run distribution among
  // accounts in the same ten-percentage-point band.
  const band = (account) =>
    Math.floor(
      Math.max(...Object.values(account.usage).map((meter) => meter.percent)) /
        10
    );
  const best = Math.min(...pool.map(band));
  const candidates = pool
    .filter((account) => band(account) === best)
    .sort((a, b) => a.name.localeCompare(b.name));
  const index =
    createHash('sha256').update(seed).digest().readUInt32BE(0) %
    candidates.length;
  return candidates[index];
}

export async function collectManagedPool(
  env,
  {
    fetch: request = fetch,
    mask = () => {},
    verifyIdentity = false,
    mode = 'report',
    sleep = sleepFor,
    log = () => {},
  } = {}
) {
  if (
    env.GITHUB_ACTIONS !== 'true' ||
    !/^[a-z\d_.-]+\/[a-z\d_.-]+$/i.test(env.GITHUB_REPOSITORY ?? '') ||
    !['workflow_dispatch', 'schedule'].includes(env.GITHUB_EVENT_NAME) ||
    !/^[1-9]\d*$/.test(env.GITHUB_RUN_ID ?? '') ||
    !env.GITHUB_TOKEN ||
    !env.ACTIONS_ID_TOKEN_REQUEST_URL ||
    !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
  ) {
    throw Error(
      'Managed credentials require a trusted GitHub Actions dispatch or schedule with OIDC.'
    );
  }
  const calls = [];
  async function get(
    url,
    headers,
    stage,
    signal = AbortSignal.timeout(30_000)
  ) {
    let response;
    try {
      response = await request(url, {
        method: 'GET',
        headers,
        redirect: 'error',
        signal,
      });
    } catch {
      throw Error(
        stage + ': request failed; response and credentials suppressed.'
      );
    }
    calls.push({ stage, method: 'GET', status: response.status });
    return response;
  }
  async function json(response, stage) {
    try {
      return await response.json();
    } catch {
      throw Error(stage + ': invalid JSON; response suppressed.');
    }
  }
  function readSecrets(data, requireAvailable = true) {
    if (!object(data)) throw Error('Pullfrog context was not an object.');
    if (typeof data.apiToken === 'string' && data.apiToken) mask(data.apiToken);
    if (
      object(data.credentialAccess) &&
      typeof data.credentialAccess.token === 'string' &&
      data.credentialAccess.token
    )
      mask(data.credentialAccess.token);
    const stored = object(data.dbSecrets) ? data.dbSecrets : {};
    for (const value of Object.values(stored))
      if (typeof value === 'string' && value) mask(value);
    if (requireAvailable && data.secretsUnavailable)
      throw Error('Pullfrog reported stored secrets unavailable.');
    return Object.entries(stored).filter(
      ([name, value]) =>
        isPoolName(name) && typeof value === 'string' && value.trim()
    );
  }

  const oidcUrl = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  if (oidcUrl.protocol !== 'https:')
    throw Error('The runner identity endpoint must use HTTPS.');
  oidcUrl.searchParams.set('audience', 'pullfrog-api');
  const identityResponse = await get(
    oidcUrl,
    { Authorization: 'Bearer ' + env.ACTIONS_ID_TOKEN_REQUEST_TOKEN },
    'runner-identity'
  );
  if (!identityResponse.ok)
    throw Error('Runner identity failed: HTTP ' + identityResponse.status);
  const identity = (await json(identityResponse, 'runner-identity')).value;
  if (typeof identity !== 'string' || !identity)
    throw Error('Runner identity returned no token.');
  mask(identity);
  const url =
    'https://pullfrog.com/api/repo/' + env.GITHUB_REPOSITORY + '/run-context';
  const headers = {
    Authorization: 'Bearer ' + env.GITHUB_TOKEN,
    'X-Pullfrog-Credential-Pools': '1',
  };
  if (verifyIdentity) {
    const negative = await get(url, headers, 'without-runner-identity');
    if (
      negative.ok &&
      readSecrets(await json(negative, 'without-runner-identity'), false).length
    ) {
      throw Error(
        'Negative control exposed an OpenCode secret without runner identity.'
      );
    }
    if (!negative.ok && ![401, 403].includes(negative.status))
      throw Error('Negative control was inconclusive: HTTP ' + negative.status);
  }
  // Same authenticated read used by Pullfrog's native action. No start,
  // prompt, model, reservation, generation or session endpoint is called.
  const response = await get(
    url,
    { ...headers, 'X-GitHub-OIDC-Token': identity },
    'with-runner-identity'
  );
  if (!response.ok)
    throw Error(
      'Authenticated Pullfrog context failed: HTTP ' + response.status
    );
  const stored = readSecrets(await json(response, 'with-runner-identity'));
  if (!stored.length)
    throw Error(
      'No OpenCode credentials found in Pullfrog organization/repository secrets.'
    );

  const credentials = new Map();
  const duplicates = [];
  const seen = new Set();
  for (const [name, raw] of stored.sort(([a], [b]) =>
    a.localeCompare(b, undefined, { numeric: true })
  )) {
    const value = raw.trim();
    if (seen.has(value)) {
      duplicates.push({ name, duplicate: true });
      continue;
    }
    seen.add(value);
    mask(value);
    credentials.set(name, value);
  }

  async function readAccount(name) {
    const signal = AbortSignal.timeout(30_000);
    let usageResponse;
    try {
      usageResponse = await get(
        'https://opencode.ai/inference/go/v1/usage',
        {
          Authorization: 'Bearer ' + credentials.get(name),
          'User-Agent': 'shift-pullfrog-quota-monitor/1.0',
        },
        'usage:' + name,
        signal
      );
    } catch {
      return { name, error: 'request failed' };
    }
    const { status } = usageResponse;
    if (status !== 200) {
      // Release the response without reading its body.
      void usageResponse.body?.cancel().catch(() => {});
      return { name, status };
    }
    let data;
    try {
      data = await usageResponse.json();
    } catch (error) {
      return {
        name,
        status,
        error:
          error instanceof SyntaxError
            ? 'invalid usage response'
            : 'request failed',
      };
    }
    try {
      return { name, status, usage: parseUsage(data) };
    } catch {
      return { name, status, error: 'invalid usage response' };
    }
  }

  const select = mode === 'select';
  const names = [...credentials.keys()];
  async function collectUsage() {
    const accounts = [...duplicates];
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(4, names.length) }, async () => {
        while (next < names.length) {
          const name = names[next++];
          let account = await readAccount(name);
          for (const delay of USAGE_RETRY_DELAYS_MS) {
            if (
              !account.error &&
              account.status !== 429 &&
              !(account.status >= 500 && account.status <= 599)
            )
              break;
            await sleep(delay);
            account = await readAccount(name);
          }
          accounts.push(account);
        }
      })
    );
    return accounts.sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { numeric: true })
    );
  }

  let accounts;
  for (let attempt = 0; ; attempt++) {
    if (select)
      log(
        `OpenCode usage pool attempt ${attempt + 1}/${POOL_RETRY_DELAYS_MS.length + 1}`
      );
    accounts = await collectUsage();
    if (!select) break;
    let hasUsable = false;
    for (const account of accounts) {
      const reason = exclusionReason(account);
      if (reason) log(`${account.name} excluded: ${reason}`);
      else hasUsable = true;
    }
    if (hasUsable || attempt === POOL_RETRY_DELAYS_MS.length) break;
    await sleep(POOL_RETRY_DELAYS_MS[attempt]);
  }

  return {
    credentials,
    report: {
      repository: env.GITHUB_REPOSITORY,
      runId: env.GITHUB_RUN_ID,
      sourceRevision: env.GITHUB_SHA,
      checkedAt: new Date().toISOString(),
      identityRequired: true,
      negativeControlVerified: verifyIdentity,
      credentialRetrievalProved: true,
      quotaReadProved: accounts.some((a) => a.status === 200 && a.usage),
      agentProcessesStarted: 0,
      modelGenerationRequestsSent: 0,
      requests: calls,
      accounts,
      integration:
        'Native action run-context protocol; standalone support not yet vendor-confirmed.',
    },
  };
}
