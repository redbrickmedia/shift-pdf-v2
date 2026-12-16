# Native Pullfrog reviews

Pullfrog dispatches `.github/workflows/pullfrog.yml` from `main`. Native Pullfrog
owns review requests, progress, GitHub reviews, approvals, and both status checks.
Reviews run on Blacksmith with `opencode-go/deepseek-v4.1-flash` at max effort.

## Shared provider accounts

Store the OpenCode keys once in Pullfrog organization secrets: `OPENCODE_API_KEY_1`,
`OPENCODE_API_KEY_2` and any further numbered accounts. This repository inherits that
pool. Add future accounts at organization scope; no per-repository copy or
workflow edit is needed. Remove stale repository overrides after checking their
consumers. The CLI prompts for a masked value:

```sh
pullfrog secret set OPENCODE_API_KEY_3 --org redbrickmedia
```

The unnumbered stored secret is ignored. The selected numbered key is supplied as
`OPENCODE_API_KEY` only in the native process environment; no duplicate stored
secret or bootstrap alias is required.

A trusted preflight reads the pool with the job's signed GitHub OIDC identity,
checks the five-hour/weekly/monthly usage and selects one healthy account before
native Pullfrog starts. Invalid, exhausted and unreadable accounts are excluded.
Selection prefers accounts below 95% rolling (five-hour) usage and below 98%
weekly usage. If none meet both thresholds, all usable accounts are eligible.
Monthly usage has no reserve threshold. In either case, selection favors a lower
bottleneck usage band across all three meters and distributes accounts in that
band by repository/run/attempt.

In both select and report modes, failed requests (including failures while
reading the response body), HTTP 429 or 5xx, and invalid usage responses are
retried after 1, 2 and 4 seconds as needed. Each request has a 30-second timeout.
HTTP 401 and 403 are not retried within a collection.

When select mode finds no usable account, it rechecks the pool after 15, 30 and
60 seconds as needed without refetching the credentials. Each collection logs
the numbered names and sanitized reasons for exclusions. The JSON report reflects
the final collection. Report mode collects the pool once, with per-key retries
and no pool-level waits.

The selected key is masked and passed only to the native step; full usage reports
are not uploaded publicly. No GitHub provider secret is needed or granted here.

This uses the native action's managed-secret context protocol, isolated in the
public helper with schema validation and fail-closed behavior. It does not start
an AI session to inspect quota. Mid-review failover and central forecast/email
alerts are separate follow-ups. Keep shell/push disabled and never add provider
keys to a shell allowlist.

## Model-free validation

[Public proof 47205669234](https://github.com/redbrickmedia/shift-pdf-v2/actions/runs/47205669234)
read this repository's Pullfrog-managed pool with a signed runner identity. All
four numbered accounts returned valid usage data, and the invalid unnumbered key
was excluded. The selected masked key also returned HTTP 200 from the usage API.
The negative control received no OpenCode key without OIDC. Every native review
job was skipped: no agent or model-generation endpoint was invoked.

The temporary proof input/job is removed from the adoption diff. After deployment,
run a fresh current-head native review to verify DeepSeek/max, both checks and the
GitHub approval. Quota-only validation does not replace that review canary.

## Reviewer policy

`reviewers.json` lists this repository's existing trusted instructions. It includes
the coding standards and domain glossary. No specialist persona definitions were
found in this repository, so `reviewers` starts empty. Existing shared specialist
selection and delegation remain available when repository-owned roles are added.

The public runtime preserves current-revision checks, automatic review deduplication,
superseded-review recovery, concise findings with reviewer attribution, and advisory
suggestions alongside approvals. The runtime takes guidance and reviewer definitions
from `main`. It skips a PR that changes `.opencode`, `.mcp.json`, `opencode.json`, or
`opencode.jsonc`, because agent configuration in those paths can run code in the
review job. OpenCode also reads `AGENTS.md` and `CLAUDE.md` from the PR checkout.

## Closing a PR during review

The trusted guard polls PR state every 15 seconds, including while the model is
thinking. Closing or merging the PR cancels that review's own workflow run.
Review runs cannot call the native reopen tool, and checkout and publication
recheck live eligibility. Once this run observes closure, reopening the PR does
not revive it; a new native review request starts a new run.

Cancellation uses the existing Pullfrog app's current-repository token through
GitHub OIDC. It stays in the trusted guard process and is revoked by the action's
post step. No new provider key, GitHub secret or workflow permission is needed.
After deployment, close a disposable PR mid-review and verify cancellation,
no subsequent approval, and that the PR remains closed.

## Public repository controls

Enable automatic reviews, re-review on pushes, GitHub approvals, reviews of Pullfrog's
own PRs and other bots, and both `pullfrog` and `pullfrog-approval` checks. Keep drafts
and auto-merge off, target any branch, and skip `release-bot[bot]`.

Disable reviews of external contributors' PRs, mentions by non-collaborators, and
issue runs from non-collaborators. The runtime also declines fork PRs. Reviews have
shell and push disabled, and execute reviewer helpers from the trusted public
`main` branch. Restrict the `pullfrog` Actions environment to `main`.

Do not make `pullfrog-approval` a required merge check until a live canary passes.
Keep Bugbot enabled until a current-head native approval, both checks, the model,
and the Blacksmith runner have been verified. Existing PRs need an initial native
review (`@pullfrog review`) before automatic re-reviews can begin.

## Maintenance and rollback

The public repository cannot call the private `shift-github-actions` repository.
`shared/source.json` records the reviewed source and adaptations for this public
copy. Public helper references follow this repository's `main`; commits to the
private shared repository do **not** automatically update this copy. Carry relevant
runtime fixes across in a reviewed PR and run the Node guard tests before merging.
No Browser-specific sparse checkout strategy is included.

Run the dependency-free tests with:

```sh
node .github/pullfrog/test.mjs
```

To roll back, disable Pullfrog in its console and keep or restore Bugbot. Remove a
required approval check before disabling its producer if it was later required.
