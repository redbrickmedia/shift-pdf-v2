import { createHash } from 'node:crypto';

const ROLLING_RESERVE_PERCENT = 95;
const WEEKLY_RESERVE_PERCENT = 98;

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

export function chooseAccount(accounts, seed) {
  const usable = accounts.filter(
    (account) =>
      account.status === 200 &&
      account.usage &&
      Object.values(account.usage).every(
        (meter) => meter.status === 'ok' && meter.percent < 100
      )
  );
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
  { fetch: request = fetch, mask = () => {}, verifyIdentity = false } = {}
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
  async function get(url, headers, stage) {
    let response;
    try {
      response = await request(url, {
        method: 'GET',
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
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
  const accounts = [];
  const seen = new Set();
  const pending = stored
    .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))
    .filter(([name, raw]) => {
      const value = raw.trim();
      if (seen.has(value)) {
        accounts.push({ name, duplicate: true });
        return false;
      }
      seen.add(value);
      mask(value);
      credentials.set(name, value);
      return true;
    });
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, pending.length) }, async () => {
      while (next < pending.length) {
        const [name] = pending[next++];
        const account = { name };
        try {
          const usageResponse = await get(
            'https://opencode.ai/inference/go/v1/usage',
            {
              Authorization: 'Bearer ' + credentials.get(name),
              'User-Agent': 'shift-pullfrog-quota-monitor/1.0',
            },
            'usage:' + name
          );
          account.status = usageResponse.status;
          if (usageResponse.ok)
            account.usage = parseUsage(
              await json(usageResponse, 'usage:' + name)
            );
        } catch {
          account.error = 'Usage unavailable or invalid; account excluded.';
        }
        accounts.push(account);
      }
    })
  );
  accounts.sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { numeric: true })
  );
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
