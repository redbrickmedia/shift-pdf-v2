import assert from 'node:assert/strict';
import test from 'node:test';
import {
  chooseAccount,
  collectManagedPool,
  isPoolName,
  parseUsage,
} from './pool.mjs';

const meter = (percent) => ({
  status: 'ok',
  percent,
  resetsAt: '2026-12-04T00:00:00Z',
});
const usage = (
  percent,
  { rolling = percent, weekly = percent, monthly = percent } = {}
) => ({
  rolling: meter(rolling),
  weekly: meter(weekly),
  monthly: meter(monthly),
});
const account = (name, percent, overrides) => ({
  name,
  status: 200,
  usage: usage(percent, overrides),
});
const env = {
  GITHUB_ACTIONS: 'true',
  GITHUB_EVENT_NAME: 'schedule',
  GITHUB_REPOSITORY: 'redbrickmedia/shift-github-actions',
  GITHUB_RUN_ID: '123',
  GITHUB_TOKEN: 'job-fixture',
  ACTIONS_ID_TOKEN_REQUEST_URL: 'https://runner.example/oidc',
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'identity-fixture',
};
const response = (status, data) => ({
  status,
  ok: status === 200,
  json: async () => data,
});

function runPool(stored, readUsage, mode = 'select') {
  const delays = [];
  const logs = [];
  let contextReads = 0;
  const result = collectManagedPool(env, {
    mode,
    sleep: async (delay) => {
      delays.push(delay);
    },
    log: (message) => logs.push(message),
    fetch: async (url, { headers }) => {
      if (String(url).startsWith('https://runner.example/'))
        return response(200, { value: 'oidc-fixture' });
      if (String(url).startsWith('https://pullfrog.com/')) {
        contextReads++;
        return response(200, { dbSecrets: stored });
      }
      return readUsage(headers.Authorization.slice('Bearer '.length));
    },
  });
  return { result, delays, logs, contextReads: () => contextReads };
}

test('discovers a growing pool including existing _1 and numbering gaps, without matching unrelated names', () => {
  for (const name of ['OPENCODE_API_KEY_1', 'OPENCODE_API_KEY_99'])
    assert.equal(isPoolName(name), true);
  for (const name of [
    'OPENCODE_API_KEY',
    'OPENCODE_API_KEY_BACKUP',
    'OTHER_API_KEY',
    'OPENCODE_API_KEY_0',
    'OPENCODE_API_KEY_01',
  ])
    assert.equal(isPoolName(name), false);
});

test('excludes invalid, exhausted, unverified and duplicate credentials while spreading healthy runs deterministically', () => {
  const accounts = [
    account('one', 20),
    account('two', 21),
    { name: 'invalid', status: 401 },
    account('empty', 100),
    {
      ...account('limited', 0),
      usage: { ...usage(0), weekly: { ...meter(10), status: 'rate-limited' } },
    },
    { name: 'duplicate', duplicate: true },
    { name: 'unreadable', status: 200 },
  ];
  const chosen = new Set(
    Array.from(
      { length: 30 },
      (_, i) => chooseAccount(accounts, 'run:' + i).name
    )
  );
  assert.deepEqual(chosen, new Set(['one', 'two']));
  assert.equal(
    chooseAccount(accounts, 'same').name,
    chooseAccount(accounts, 'same').name
  );
  assert.equal(
    chooseAccount([...accounts, account('healthier', 0)], 'same').name,
    'healthier'
  );
  assert.throws(
    () => chooseAccount([account('empty', 100)], 'same'),
    /No usable/
  );
});

test('prefers a key at 50% rolling usage over one at the 95% rolling cutoff', () => {
  // Keep both accounts in the same bottleneck band so the seed would otherwise choose the reserve key.
  const accounts = [
    account('preferred', 50, { monthly: 90 }),
    account('reserve', 50, { rolling: 95 }),
  ];
  assert.equal(chooseAccount(accounts, 'same').name, 'preferred');
});

test('prefers a key at 50% weekly usage over one at the 98% weekly cutoff', () => {
  const accounts = [
    account('preferred', 50, { monthly: 90 }),
    account('reserve', 50, { weekly: 98 }),
  ];
  assert.equal(chooseAccount(accounts, 'same').name, 'preferred');
});

test('keeps a key at 94% rolling and 97% weekly usage eligible for preferred selection', () => {
  const accounts = [
    account('alternative', 90),
    account('near-cutoffs', 50, { rolling: 94, weekly: 97 }),
  ];
  assert.equal(chooseAccount(accounts, 'same').name, 'near-cutoffs');
});

test('uses the existing seeded selection among usable keys when all are in reserve', () => {
  const accounts = [
    account('empty', 100),
    account('rolling-reserve', 50, { rolling: 95 }),
    account('weekly-reserve', 50, { weekly: 98 }),
  ];
  assert.equal(chooseAccount(accounts, 'review-start').name, 'rolling-reserve');
  assert.equal(chooseAccount(accounts, 'same').name, 'weekly-reserve');
});

test('keeps a key with 99% monthly usage eligible for preferred selection', () => {
  const accounts = [
    account('alternative', 90),
    account('high-monthly', 50, { monthly: 99 }),
  ];
  assert.equal(chooseAccount(accounts, 'same').name, 'high-monthly');
});

test('usage parsing accepts only complete safe quota fields', () => {
  assert.equal(
    parseUsage({ usage: usage(10) }).rolling.resetsAt,
    '2026-12-04T00:00:00.000Z'
  );
  for (const value of [
    undefined,
    {},
    { usage: { rolling: meter(0) } },
    { usage: usage(101) },
    { usage: usage('10') },
  ]) {
    assert.throws(() => parseUsage(value), /Invalid usage/);
  }
});

test('the collector uses only model-free GETs, masks trimmed credentials and reads more than four accounts with bounded concurrency', async () => {
  let active = 0;
  let peak = 0;
  const masks = [];
  const stored = Object.fromEntries(
    Array.from({ length: 7 }, (_, i) => [
      'OPENCODE_API_KEY_' + (i + 1),
      ' credential-' + i + ' ',
    ])
  );
  stored.UNRELATED_SECRET = 'other-fixture';
  stored.OPENCODE_API_KEY = 'legacy-fixture';
  stored.OPENCODE_API_KEY_20 = stored.OPENCODE_API_KEY_1;
  const result = await collectManagedPool(env, {
    mask: (value) => masks.push(value),
    fetch: async (url, options) => {
      url = String(url);
      assert.equal(options.method, 'GET');
      assert.equal(options.redirect, 'error');
      if (url.startsWith('https://runner.example/'))
        return response(200, { value: 'oidc-fixture' });
      if (
        url ===
        'https://pullfrog.com/api/repo/redbrickmedia/shift-github-actions/run-context'
      ) {
        assert.equal(options.headers['X-GitHub-OIDC-Token'], 'oidc-fixture');
        return response(200, { dbSecrets: stored });
      }
      assert.equal(url, 'https://opencode.ai/inference/go/v1/usage');
      assert.notEqual(options.headers.Authorization, 'Bearer legacy-fixture');
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setImmediate(resolve));
      active--;
      return response(200, { usage: usage(10) });
    },
  });
  assert.equal(result.report.accounts.length, 8);
  assert.equal(result.credentials.size, 7);
  assert.equal(result.credentials.has('OPENCODE_API_KEY'), false);
  assert.equal(peak, 4);
  assert.ok(masks.includes('credential-0'));
  assert.ok(!JSON.stringify(result.report).includes('credential-'));
  assert.equal(result.report.modelGenerationRequestsSent, 0);
});

test('the collector does not mask empty context tokens', async () => {
  const masks = [];
  await collectManagedPool(env, {
    mask: (value) => masks.push(value),
    fetch: async (url) => {
      url = String(url);
      if (url.startsWith('https://runner.example/'))
        return response(200, { value: 'oidc-fixture' });
      if (
        url ===
        'https://pullfrog.com/api/repo/redbrickmedia/shift-github-actions/run-context'
      ) {
        return response(200, {
          apiToken: '',
          credentialAccess: { token: '' },
          dbSecrets: { OPENCODE_API_KEY_1: 'fixture-key' },
        });
      }
      return response(200, { usage: usage(10) });
    },
  });
  assert.deepEqual(
    masks.filter((value) => value === ''),
    []
  );
  assert.ok(masks.includes('fixture-key'));
});

test('one unavailable or malformed account cannot suppress other accounts or leak error responses', async () => {
  const result = await collectManagedPool(env, {
    sleep: async () => {},
    fetch: async (url, options) => {
      url = String(url);
      if (url.startsWith('https://runner.example/'))
        return response(200, { value: 'oidc-fixture' });
      if (url.startsWith('https://pullfrog.com/'))
        return response(200, {
          dbSecrets: {
            OPENCODE_API_KEY_1: 'bad-fixture',
            OPENCODE_API_KEY_2: 'good-fixture',
          },
        });
      if (options.headers.Authorization === 'Bearer bad-fixture')
        throw Error('never log bad-fixture');
      return response(200, { usage: usage(0) });
    },
  });
  assert.equal(result.report.quotaReadProved, true);
  assert.equal(
    chooseAccount(result.report.accounts, 'test').name,
    'OPENCODE_API_KEY_2'
  );
  assert.ok(!JSON.stringify(result.report).includes('bad-fixture'));
});

test('a key that returns HTTP 503 twice is used once its usage is readable', async () => {
  let reads = 0;
  const { result, delays } = runPool(
    { OPENCODE_API_KEY_1: 'recovering-fixture' },
    () => (++reads <= 2 ? response(503) : response(200, { usage: usage(10) }))
  );
  assert.equal(
    chooseAccount((await result).report.accounts, 'test').name,
    'OPENCODE_API_KEY_1'
  );
  assert.equal(reads, 3);
  assert.deepEqual(delays, [1_000, 2_000]);
});

test('usage reads recover from a timeout, invalid JSON, or invalid meters', async () => {
  let reads = 0;
  const { result, delays } = runPool(
    { OPENCODE_API_KEY_1: 'transient-fixture' },
    () => {
      switch (++reads) {
        case 1:
          throw new DOMException('fixture timeout', 'TimeoutError');
        case 2:
          return {
            ...response(200),
            json: async () => {
              throw SyntaxError('fixture body');
            },
          };
        case 3:
          return response(200, { usage: { rolling: meter(10) } });
        default:
          return response(200, { usage: usage(10) });
      }
    }
  );
  assert.equal(
    chooseAccount((await result).report.accounts, 'test').name,
    'OPENCODE_API_KEY_1'
  );
  assert.deepEqual(delays, [1_000, 2_000, 4_000]);
});

test('HTTP 401 and 403 are not retried within a collection', async () => {
  const reads = [];
  const { result, delays } = runPool(
    {
      OPENCODE_API_KEY_1: 'unauthorized-fixture',
      OPENCODE_API_KEY_2: 'forbidden-fixture',
      OPENCODE_API_KEY_3: 'healthy-fixture',
    },
    (key) => {
      reads.push(key);
      if (key === 'unauthorized-fixture') return response(401);
      if (key === 'forbidden-fixture') return response(403);
      return response(200, { usage: usage(10) });
    }
  );
  assert.equal(
    chooseAccount((await result).report.accounts, 'test').name,
    'OPENCODE_API_KEY_3'
  );
  assert.deepEqual(reads, [
    'unauthorized-fixture',
    'forbidden-fixture',
    'healthy-fixture',
  ]);
  assert.deepEqual(delays, []);
});

test('a transport failure reading a 200 response is retried and logged as a request failure', async () => {
  const secret = 'body-transport-fixture';
  let reads = 0;
  const { result, delays, logs } = runPool(
    {
      OPENCODE_API_KEY_1: secret,
      OPENCODE_API_KEY_2: 'healthy-fixture',
    },
    (key) => {
      if (key !== secret) return response(200, { usage: usage(10) });
      reads++;
      return {
        ...response(200),
        json: async () => {
          throw new TypeError('terminated', {
            cause: Object.assign(new Error(secret), { code: 'ECONNRESET' }),
          });
        },
      };
    }
  );
  assert.equal(
    chooseAccount((await result).report.accounts, 'test').name,
    'OPENCODE_API_KEY_2'
  );
  assert.equal(reads, 4);
  assert.deepEqual(delays, [1_000, 2_000, 4_000]);
  assert.ok(logs.includes('OPENCODE_API_KEY_1 excluded: request failed'));
  assert.ok(!logs.join('\n').includes(secret));
});

test('select mode rechecks rate-limited usage without refetching Pullfrog secrets', async () => {
  let reads = 0;
  const { result, delays, logs, contextReads } = runPool(
    {
      OPENCODE_API_KEY_1: 'limited-fixture',
      OPENCODE_API_KEY_2: 'exhausted-fixture',
    },
    (key) => {
      if (key === 'exhausted-fixture')
        return response(200, { usage: usage(10, { weekly: 100 }) });
      if (++reads === 1)
        return response(200, {
          usage: {
            ...usage(10),
            rolling: { ...meter(10), status: 'rate-limited' },
          },
        });
      return response(200, { usage: usage(10) });
    }
  );
  assert.equal(
    chooseAccount((await result).report.accounts, 'test').name,
    'OPENCODE_API_KEY_1'
  );
  assert.deepEqual(delays, [15_000]);
  assert.equal(contextReads(), 1);
  assert.equal(
    logs.filter((line) =>
      line.includes('OPENCODE_API_KEY_1 excluded: rolling rate-limited')
    ).length,
    1
  );
  assert.equal(
    logs.filter((line) =>
      line.includes('OPENCODE_API_KEY_2 excluded: weekly 100%')
    ).length,
    2
  );
});

test('select mode exhausts exactly three increasing pool waits before selection fails', async () => {
  let reads = 0;
  const { result, delays, logs } = runPool(
    { OPENCODE_API_KEY_1: 'exhausted-fixture' },
    () => {
      reads++;
      return response(200, { usage: usage(10, { weekly: 100 }) });
    }
  );
  const { report } = await result;
  assert.throws(
    () => chooseAccount(report.accounts, 'test'),
    /No usable OpenCode Go account/
  );
  assert.deepEqual(delays, [15_000, 30_000, 60_000]);
  assert.equal(reads, 4);
  assert.equal(
    logs.filter((line) =>
      line.includes('OPENCODE_API_KEY_1 excluded: weekly 100%')
    ).length,
    4
  );
});

test('select mode logs safe exclusion reasons without response bodies, headers or key values', async () => {
  const stored = {
    OPENCODE_API_KEY_1: 'http-fixture',
    OPENCODE_API_KEY_2: 'json-fixture',
    OPENCODE_API_KEY_3: 'network-fixture',
    OPENCODE_API_KEY_4: 'healthy-fixture',
    OPENCODE_API_KEY_5: 'healthy-fixture',
    OPENCODE_API_KEY_6: 'http-429-fixture',
  };
  const reads = new Map();
  const { result, logs } = runPool(stored, (key) => {
    reads.set(key, (reads.get(key) ?? 0) + 1);
    if (key === 'http-fixture') return response(503, 'body-fixture ' + key);
    if (key === 'http-429-fixture') return response(429, 'body-fixture ' + key);
    if (key === 'json-fixture')
      return response(200, { usage: 'body-fixture ' + key });
    if (key === 'network-fixture') throw Error('Authorization: Bearer ' + key);
    return response(200, { usage: usage(10) });
  });
  assert.equal(
    chooseAccount((await result).report.accounts, 'test').name,
    'OPENCODE_API_KEY_4'
  );
  for (const reason of [
    'OPENCODE_API_KEY_1 excluded: HTTP 503',
    'OPENCODE_API_KEY_2 excluded: invalid usage response',
    'OPENCODE_API_KEY_3 excluded: request failed',
    'OPENCODE_API_KEY_5 excluded: duplicate credential',
    'OPENCODE_API_KEY_6 excluded: HTTP 429',
  ])
    assert.ok(
      logs.some((line) => line.includes(reason)),
      reason
    );
  for (const secret of [
    ...Object.values(stored),
    'body-fixture',
    'Authorization',
    'Bearer',
  ]) {
    assert.ok(!logs.join('\n').includes(secret));
  }
  assert.equal(reads.get('http-fixture'), 4);
  assert.equal(reads.get('http-429-fixture'), 4);
  assert.equal(reads.get('healthy-fixture'), 1);
});

test('report mode returns quota data without waiting for another pool collection', async () => {
  let reads = 0;
  const { result, delays } = runPool(
    { OPENCODE_API_KEY_1: 'exhausted-fixture' },
    () => {
      reads++;
      return response(200, { usage: usage(100) });
    },
    'report'
  );
  assert.equal((await result).report.accounts[0].usage.weekly.percent, 100);
  assert.equal(reads, 1);
  assert.deepEqual(delays, []);
});

test('report mode retries an HTTP 503 once and does not recheck an exhausted pool', async () => {
  let reads = 0;
  const { result, delays, contextReads } = runPool(
    { OPENCODE_API_KEY_1: 'exhausted-fixture' },
    () =>
      ++reads === 1 ? response(503) : response(200, { usage: usage(100) }),
    'report'
  );
  const { report } = await result;
  assert.equal(report.quotaReadProved, true);
  assert.equal(report.accounts[0].usage.weekly.percent, 100);
  assert.equal(reads, 2);
  assert.deepEqual(delays, [1_000]);
  assert.equal(contextReads(), 1);
});

test('an unnumbered secret alone cannot bootstrap the numbered pool', async () => {
  await assert.rejects(
    collectManagedPool(env, {
      fetch: async (url) => {
        url = String(url);
        if (url.startsWith('https://runner.example/'))
          return response(200, { value: 'oidc-fixture' });
        assert.ok(
          url.startsWith('https://pullfrog.com/'),
          'No quota request may use the unnumbered key'
        );
        return response(200, {
          dbSecrets: { OPENCODE_API_KEY: 'legacy-fixture' },
        });
      },
    }),
    /No OpenCode credentials/
  );
});

test('an absent identity, local execution, fork event or unavailable Pullfrog secret store fails closed', async () => {
  for (const override of [
    { GITHUB_ACTIONS: 'false' },
    { GITHUB_EVENT_NAME: 'pull_request' },
    { GITHUB_TOKEN: '' },
  ]) {
    await assert.rejects(
      collectManagedPool(
        { ...env, ...override },
        { fetch: () => assert.fail() }
      ),
      /trusted GitHub/
    );
  }
  await assert.rejects(
    collectManagedPool(env, {
      fetch: async (url) =>
        String(url).startsWith('https://runner.example/')
          ? response(200, { value: 'oidc-fixture' })
          : response(200, { secretsUnavailable: true }),
    }),
    /stored secrets unavailable/
  );
});

test('the model-free identity audit rejects disclosure without OIDC and accepts explicit withholding', async () => {
  for (const disclose of [false, true]) {
    const run = collectManagedPool(env, {
      verifyIdentity: true,
      fetch: async (url, options) => {
        url = String(url);
        if (url.startsWith('https://runner.example/'))
          return response(200, { value: 'oidc-fixture' });
        if (url.startsWith('https://pullfrog.com/')) {
          if (!options.headers['X-GitHub-OIDC-Token'] && !disclose)
            return response(200, { secretsUnavailable: true });
          return response(200, {
            dbSecrets: { OPENCODE_API_KEY_1: 'fixture-key' },
          });
        }
        return response(200, { usage: usage(0) });
      },
    });
    if (disclose) await assert.rejects(run, /Negative control exposed/);
    else assert.equal((await run).report.negativeControlVerified, true);
  }
});
