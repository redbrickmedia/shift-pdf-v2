import { readReviewRevision } from '../pullfrog-review-gate/gate.mjs';

// The installation token stays in the trusted guard process. The agent receives
// only its existing local guard URL, never a new GitHub credential.
export function reviewLifecycle(
  snapshot,
  context,
  github,
  cancellationGithub,
  onCancelError = () => {}
) {
  let closed = false;
  let cancelled = false;
  let pending;
  const reportedFailures = new Set();
  function refresh({ fresh = false } = {}) {
    // Tool checks must not reuse a read begun before that check arrived.
    // Once it settles, start (or join) a read begun after this call.
    if (pending)
      return fresh ? pending.catch(() => {}).then(() => refresh()) : pending;
    pending = (async () => {
      const revision = closed
        ? { state: 'closed' }
        : await readReviewRevision(snapshot, context, github);
      if (revision.state !== 'closed') return revision;
      // Closing ends this review even if someone subsequently reopens the PR.
      closed = true;
      if (!cancelled) {
        try {
          await cancellationGithub.request(
            '/actions/runs/' + context.runId + '/cancel',
            { method: 'POST', empty: true }
          );
          cancelled = true;
        } catch (error) {
          // Remain closed to tools and retry on the next poll. A transport
          // failure must never restore the ability to publish or reopen.
          const status =
            /^GitHub POST \/actions\/runs\/[1-9]\d*\/cancel failed \(([45]\d{2})\)\.$/.exec(
              error?.message ?? ''
            )?.[1];
          const reason = status
            ? 'HTTP ' + status
            : error?.name === 'TimeoutError'
              ? 'request timeout'
              : 'transport or unexpected error';
          if (!reportedFailures.has(reason) && reportedFailures.size < 5) {
            reportedFailures.add(reason);
            // Never forward raw errors, response bodies or credentials.
            await Promise.resolve()
              .then(() =>
                onCancelError(
                  'Pullfrog workflow cancellation failed (' +
                    reason +
                    '); the PR remains blocked and cancellation will retry.\n'
                )
              )
              .catch(() => {});
          }
        }
      }
      return { state: 'closed' };
    })().finally(() => {
      pending = undefined;
    });
    return pending;
  }
  return { refresh };
}

export function watchReviewLifecycle(
  lifecycle,
  timers = { setInterval, clearInterval }
) {
  const poll = () => lifecycle.refresh().catch(() => {});
  const timer = timers.setInterval(poll, 15_000);
  timer.unref?.();
  void poll();
  return () => timers.clearInterval(timer);
}
