# Codebase Audit — reference

Reference material for the `codebase-audit` skill. The workflow points here at the steps that need it.

## 1. Output format

Render the report as a single chat message in this shape.

````md
# Codebase Audit — <target>

**Commit:** <sha>, <clean | dirty> · **Access:** <full repo | fragments>
**Coverage:** <a> of <n> units audited
**Refutation:** <run on <k> findings | none qualified | not run — no subagent tool>
**Headline:** <one sentence — the single most dangerous thing found>

## System as implemented
- **Entry points:** <each with `path:line`>
- **State owners:** <which module writes which state>
- **Persistence and cache:** <stores, and what is cached from what>
- **Background flows:** <jobs, consumers, schedulers>
- **External dependencies:** <each service the code calls>
- **Docs vs. code:** <where they disagree, or "no disagreement found">

## Coverage
| Unit | Files | Status |
|---|---|---|
| `POST /payouts` → payout service → ledger | `src/handlers/payout.ts`, `src/services/payout.ts`, `src/db/ledger.ts` | audited |
| nightly reconcile job | `src/jobs/reconcile.ts` | not audited — below the cut |

## Invariants
| # | Invariant | Relied on at | Enforced by |
|---|---|---|---|
| I1 | A payout is submitted to the rail at most once | `src/services/payout.ts:55` | nowhere |
| I2 | `amount` is integer cents | `src/db/ledger.ts:31` | type at the handler; not at the job entry |

<n> more invariants are enforced at a single point and are not listed.

## Findings

### [Critical] Payout submitted twice when the rail call times out
- **Location:** `src/services/payout.ts:55-88` (called from `src/handlers/payout.ts:18`, `src/jobs/retry.ts:40`)
- **Source:** I1
- **Root cause:** <one sentence>
- **Trigger:** 1. <step> 2. <step> 3. <step>
- **Evidence:** traced — `src/handlers/payout.ts:18` → `src/services/payout.ts:55` → `:71` (timeout thrown after the rail accepted) → `src/jobs/retry.ts:40` resubmits
- **Blast radius:** <what breaks, who is affected, silent or loud, recoverable or not>
- **Smallest safe fix:** <one sentence, with its constraint or tradeoff>

### [High] ...

### [Medium] ...

## Low
- `path/to/file.ts:201` — <claim, with its trigger> (traced). **Fix:** <fix>.

## Unverified
- `path/to/file.ts:77` — <claim>. **Decided by:** <the fact>, in <where it lives>.

## Security leads
- `path/to/file.ts:12` — <what was seen>. Not established; run the `security-audit` skill.

## Fix order
1. <finding title> — patch (hours). Hazard: <hazard or "none">. Next: `debug`.
2. <finding title> — structural (days to weeks). Hazard: <hazard>. Next: `refactor`.
3. <finding title> — patch (hours). Hazard: none. Next: none, apply directly.

Then the Lows, in the order listed.

## Sweep summary
- **Candidates:** <n> recorded → <c> confirmed, <u> unverified, <d> dropped.
- **Correctness:** <one line — "4 findings above" or "no findings">.
- **Scaling:** <one line>.
- **Structure:** <one line>.
````

Rules for the rendered report:

- **System as implemented is 15 lines or fewer.**
- **One row per unit in Coverage.** Every unit from Step 3 appears, audited or not.
- **The Invariants table lists only invariants that are not enforced at a single point.** The enforced ones are a count.
- **Critical, High, and Medium findings use the full shape; Low findings are one line each.** Each field is one sentence. The trigger is at most five steps.
- **Every finding cites `path:line` and has a trigger.** Without both it is not a finding. A Low finding states its trigger inside the claim.
- **Source is the invariant's number**, or the failure class when no listed invariant is broken.
- **Evidence is `traced` or `predicted`.** `reproduced` appears only on a finding the user asked to have reproduced, and it quotes the command and the failing line.
- **A scaling finding is always `predicted`**, and gives the arithmetic, the size at which it breaks, and any outside limit that size was computed against: "one query per row; 10,000 rows is 10,000 round trips, about 30 s at 3 ms each."
- **Findings are ordered by severity, then by blast radius.**
- **Uncertainty lives in the Unverified section, not in adverbs.** A confirmed finding is stated flatly; one that cannot be stated flatly is unverified.
- **Fix order ranks every Critical, High, and Medium finding**, one line each, then names the Lows as a group.
- **An empty section stays, with "none".** A group (correctness, scaling, structure) that was swept and produced nothing says so in the sweep summary.
- **Dropped candidates are a count.** List them only when the user asks.
- **No praise, and no description of what the code does** beyond the System section.

## 2. Invariant categories

An invariant is a fact the code relies on without re-checking it at the point of use. Look for one of each kind in every unit.

- **Ownership** — exactly one module writes this state.
- **Uniqueness** — at most one row, job, lock holder, or subscription per key.
- **Ordering** — A happens before B: initialization before use, a migration before the deploy that needs it, events in sequence.
- **Atomicity** — these writes land together or not at all.
- **Idempotency** — running it twice equals running it once. Applies to anything behind a retry: handlers, queue consumers, webhooks, restartable jobs.
- **Validated upstream** — "the caller already checked, normalized, or authorized this."
- **Shape and range** — non-null, non-empty, bounded in size, sorted, in a known unit (cents, not dollars), a known zone (UTC), a known encoding.
- **Lifecycle** — every acquire has a release on every path: connections, locks, listeners, timers, subscriptions, temporary files.
- **Single source of truth** — a cached, derived, or duplicated value equals its source.
- **Dependency behavior** — the downstream call answers, in time, completely, and once.
- **Environment** — one instance, one region, a monotonic clock, a data set that fits in memory.

Where unenforced invariants show themselves: comments containing "assumes", "should never", or "can't happen"; non-null assertions, unwraps, and casts; `catch` blocks that swallow; module-level mutable state; a read followed later by a write of the same record; an `else` branch that does nothing.

## 3. Failure classes

Walk every class across every audited unit. A match is a candidate only once it has a trigger. The trigger may be a change someone will make to the code or its content; say so in the trigger, and [§ 5](#5-severity) caps its severity.

**Correctness**

- **Read-modify-write and check-then-act** with no transaction, lock, or conditional write between the read and the write.
- **Partial failure** — a multi-step operation that can fail between steps and leaves half-written state with nothing to compensate.
- **Retried non-idempotent work** — client retries, queue or webhook redelivery, a job restarted mid-run.
- **Swallowed errors** — a `catch` that logs and continues, an ignored promise or returned error, an aggregate that hides individual failures, a default value returned on failure.
- **State machines** — a transition applied without checking the current state; a terminal state that can be re-entered.
- **Boundary arithmetic** — off-by-one, the empty collection, the page boundary, integer overflow, money in floats, rounding applied at the wrong step.
- **Time, encoding, precision** — timezone and daylight-saving assumptions, clock skew between machines, locale-dependent parsing, Unicode normalization, silent truncation.
- **Lifecycle leaks** — a resource acquired and not released on the error path.
- **Shared mutable state** — state shared across requests, interleaving at `await` points, an object used from several threads that is not safe for it.
- **Startup and shutdown** — in-flight work lost on termination or deploy, a dependency used before it is initialized.
- **Cache coherence** — stale after a write, a stampede on expiry, a key that omits a dimension (tenant, locale, version) and so collides.

**Scaling** — state the size at which each one breaks.

- **Per-item round trips** — a query or request inside a loop; nested loops over collections that grow.
- **Unbounded work** — a query with no limit, offset pagination on a large table, load-everything-then-filter, a whole payload or stream buffered in memory, a cache or map with no eviction, a queue with no bound.
- **Full scans** — a query shape with no index that can serve it.
- **Blocking on a shared path** — synchronous I/O or heavy CPU on the event loop, a lock held across I/O, a global lock.
- **Uncontrolled calls out** — no timeout, no concurrency limit, no backpressure; a retry with no backoff or cap; a fan-out per request.
- **Single-instance assumptions** — in-memory state, local disk, or an in-process scheduler that double-fires at two instances.

**Structure** — the trigger is the concrete change or dependency failure that exposes the flaw ("adding a currency means editing these seven files"), never a judgement of taste. Load the `codebase-design` skill and name the flaw with its terms.

- **Two sources of truth** for one fact.
- **One requirement, many files** — a change that needs synchronized edits across unrelated modules. Cite the commits where they changed together (`git log --name-only`).
- **Leaky abstraction or shallow module** — callers must know the implementation to call it correctly.
- **Cycles and layering violations.**
- **A module that owns too much** — unrelated reasons to change in one place.
- **Types that lie** — casts, `any`, a field marked optional that every path requires.
- **Dependency-failure blind spots** — for each external dependency: what each flow does when it is slow, returns partial data, or restarts mid-operation. An error turned into an empty result is the common one.

## 4. Falsifiers

A candidate is confirmed only after every applicable place below has been read and none of them prevents the trigger.

- **Every caller** — one of them may already validate, normalize, or hold the lock.
- **Middleware, decorators, interceptors, and framework defaults** — body-size limits, a transaction per request, automatic retries, built-in escaping. When a dependency's default decides the candidate, read the installed source and cite its lines.
- **Schema and database constraints** — unique indexes, foreign keys, check constraints, `NOT NULL`, and the migrations that created them.
- **Types** — whether the type makes the bad state unrepresentable, or only looks as if it does.
- **Transactions and locks around the call site** — often in the caller, not the callee.
- **Configuration in the repo** — timeouts, pool sizes, queue visibility timeouts, maximum retries, deduplication windows.
- **Reachability** — the path is wired to an entry point and not dead, and any feature flag guarding it can be on.
- **Tests that pin the behavior** — a test asserting the behavior shows it is intended; the candidate is then a design disagreement, not a defect, and is dropped unless it breaks a stated invariant.

When the control that would decide a candidate is not on disk — gateway rules, infrastructure settings, a managed service's configuration, the shape of production data — the candidate is unverified.

## 5. Severity

Assign by consequence. Only confirmed findings get a severity.

- **Critical** — on a main flow under ordinary operation, with no unusual timing or load: durable data is lost or corrupted, a wrong result is returned as if correct, or the service goes down.
- **High** — the same consequences, behind a condition that is realistic and will occur: two concurrent requests, a retry after a timeout, a dependency failing mid-operation, roughly ten times today's data or load.
- **Medium** — bounded and recoverable: a loud failure limited to one request, user, or job; a leak that needs days to matter; a cliff near a hundred times today's size; a structural flaw that taxes every change without causing wrong behavior.
- **Low** — real, with a minor consequence.

A finding whose trigger needs a future change to the code or its content is Medium at most: Medium when the change is routine and no test, type, or check would catch the break, Low otherwise.

Three discriminators settle most ties: a silent failure outranks a loud one, a durable effect outranks a transient one, and "will happen in normal use" outranks "can happen". If the concrete damage cannot be stated, the severity is lower than it feels.
