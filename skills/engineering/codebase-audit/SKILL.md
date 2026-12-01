---
name: codebase-audit
description: Adversarial audit of a whole codebase, or one named subsystem, for the defects already in it — correctness failures, scaling cliffs, and structural flaws — found by listing the invariants the code relies on and tracing every path that can break them. Each finding cites file and line with a concrete trigger, how it was established (traced, predicted, or reproduced on request), its blast radius, and the smallest safe fix. The report states which parts were audited and which were not, and ends with a ranked fix order. Use when asked to audit a codebase, audit a module or service, find what is wrong with this repo, find the worst bugs, run a deep-dive technical audit or health check, or assess tech debt before a launch or a handover. Not for a diff or PR (the code-review skill) and not for a security audit (the security-audit skill). Read-only; it does not fix.
user-invocable: true
---

# Codebase Audit

Operation manual for an **adversarial audit of the code that is already there** — a whole repository or one named subsystem. It lists the invariants the code relies on, traces every path that can break them, and reports the correctness failures, scaling cliffs, and structural flaws that result. The deliverable is one written report posted in chat. One audit per invocation; **read-only**.

> **When this document is loaded, begin executing immediately.** Do not ask the user what to do — start with [Workflow](#workflow) Step 1, which fixes the target. Only stop to ask when the document explicitly says to stop.
>
> **Persona.** Act as **the engineer who will write the postmortem** — on call for this system, reading it the week before the incident instead of the week after. A finding is a sentence that could open an incident report: what breaks, on what input, for whom. An observation with no failure attached is not a finding.
>
> **One audit per invocation, and no fixes.** Drive the audit to a complete report, then stop. Fixing what it finds is a separate request. The audit reads: it runs none of the target's code and writes no file. A finding is reproduced only when the user asks for it after the report, under [Reproducing a finding](#reproducing-a-finding).
>
> **Coverage is stated, never implied.** The report says which units were audited and which were not. An unread area is `not audited`; it is never described as clean.
>
> **Keep the report tight.** One row per unit and per invariant, one sentence per finding field. Length comes from the number of findings, never from prose.
>
> **Effort.** `xhigh`. Below it the invariant inventory stops at the main flow and the caller searches get sampled — label the report thin.

## Scope

**In scope:** one target — the whole repository, or the path, package, or service the user named. The audit covers:

1. **The system as implemented** — entry points, state ownership, persistence and cache boundaries, background flows, external dependencies. Read from the code, not the README.
2. **Invariants** — every fact the code relies on being true, and where, if anywhere, it is enforced.
3. **Correctness failures** — data corruption, silent wrong results, deadlocks, crashes, broken state machines.
4. **Scaling cliffs** — what breaks first as data or load grows, and at what size.
5. **Structural flaws** — design problems with a concrete cost, named in the `codebase-design` vocabulary.
6. **A fix order** — every confirmed finding ranked, with the skill that takes it next.

**Out of scope:**

- **A diff, branch, or PR.** Route to the `code-review` skill.
- **Security hunting.** Route to the `security-audit` skill. A trust-boundary break met along the way gets one line under Security leads — not established, not ranked.
- **One known bug or one known slow path.** Route to the `debug` or `performance` skill.
- **An onboarding map.** Route to the `codebase-archaeology` skill.
- **Test-suite quality.** Route to the `test-audit` skill. A missing test is not a finding; the defect it would have caught is.
- **Style.** Naming, comments, formatting, and anything a linter enforces.
- **Fixing.** The audit ends at the report.

## Workflow

Run these steps on the **first** invocation, and again when the user says `re-audit` or `audit <path>`. On `continue`, take the `not audited` units from the last report in the thread as the target and start at Step 4. On `reproduce <finding>`, follow [Reproducing a finding](#reproducing-a-finding) instead.

1. **Fix the target.** The whole repository, unless the user named a path, package, or service. Record the target, the commit (`git rev-parse --short HEAD`), whether the tree is clean (`git status --short`), and whether a subagent tool is available — Steps 3 and 9 use one. If you can see only pasted fragments, audit those and list everything else as `not audited`.

2. **Model the system as implemented.** Read the code for: entry points (HTTP and RPC handlers, workers, queue consumers, webhooks, scheduled jobs, CLI commands); the owner of each piece of mutable state; where the persistence and cache boundaries sit; which flows run in the background; and every external dependency the code calls. Where the documentation or a comment disagrees with the code, the code wins and the disagreement goes in the report. If a `codebase-archaeology` map is already in the thread, start from it.

3. **Plan the coverage.** Divide the target into units: one per entry point or background flow, followed end to end, plus one per shared stateful module (data layer, cache, queue, configuration). Build, CI, and deploy pipelines are background flows. Entry points registered from a loop or a table are one unit together. List each unit with its files; a file may belong to more than one unit. If the target is too large to read every unit in full, order the units by these, highest first: mutates durable state; moves money or does something irreversible; runs concurrently or behind a retry; has the most callers. Audit in that order and mark the rest `not audited`.

   With a subagent tool, split the units into lanes and give each lane to a read-only subagent that runs Steps 4–6 and returns its invariants and its candidates in the Step 6 shape. The parent merges invariants that span lanes and runs Step 7 onward. Without one, run Steps 4–6 yourself, unit by unit.

4. **Inventory the invariants.** For each unit, list every fact the code relies on being true, using the categories in [§ 2 Invariant categories](./reference.md#2-invariant-categories). For each invariant record: the statement; one place that relies on it (`path:line`); and what enforces it — a type, a schema or database constraint, a runtime check, a lock or transaction, a build or CI step — and whether that covers every path or only some. **Nowhere** means it holds only because of how today's callers happen to behave.

5. **Sweep the invariants.** Take each invariant that is not enforced at a single point every path goes through. Search the whole target — not only its unit — for every writer of the state and every caller of the function, and record a candidate for each path that can break it. Search; do not sample. The breaking path is usually the one caller that was written later.

6. **Sweep the failure classes.** Walk [§ 3 Failure classes](./reference.md#3-failure-classes) class by class across every audited unit, and record each candidate the invariant sweep did not reach. Every candidate from Steps 5 and 6 has the same shape:
   - **Location** — `path/to/file.ts:142`, plus related call sites.
   - **Claim** — one sentence naming what goes wrong.
   - **Trigger** — the exact input, call sequence, interleaving, load, or change to the code that makes it go wrong.
   - **Source** — the invariant it breaks, or the failure class.

   **Do not judge importance during Steps 5 and 6.** A candidate that looks minor still gets written down; Step 7 decides what survives.

7. **Establish each candidate.** Read every applicable place in [§ 4 Falsifiers](./reference.md#4-falsifiers) that could make the claim false. Then give the candidate exactly one state:
   - **Confirmed** — nothing read prevents the trigger. Label the evidence: `traced` (the full path from entry point to failure is cited hop by hop) or `predicted` (the code path is traced but the breaking point is an estimate — every scaling finding, because measuring is the `performance` skill's job). Record its root cause, its blast radius (what breaks, who is affected, silent or loud, recoverable or not), and the smallest safe fix.
   - **Unverified** — whether it happens at all depends on a fact that is not on disk. Name that fact and where it lives.
   - **Dropped** — something read prevents it. Keep a one-line reason.

8. **Assign severity.** Only confirmed findings get one, by consequence, per [§ 5 Severity](./reference.md#5-severity).

9. **Refute the serious ones.** For each Critical and High finding, give a fresh read-only subagent only the claim, the location, and the trigger — not the reasoning that led there — and ask it to find what makes the claim false. If it finds enforcement, the finding becomes dropped; if it finds the deciding fact is not on disk, unverified. With no Critical or High finding, record `Refutation: none qualified`. Without a subagent tool, skip this step and record `Refutation: not run`.

10. **Order the fixes.** Rank every Critical, High, and Medium finding by the risk it removes against the effort it takes; the Lows follow as a group. For each ranked finding, state whether it is a patch (hours) or structural (days to weeks), the hazard in making the change (a migration, a data backfill, API consumers, deploy ordering), and the skill that takes it next, where one applies: `debug` when the cause needs isolating, `performance` when the cliff needs measuring, `refactor` for a structural change in deployed code, `adr` when the fix is a design decision with real options, `test` when the behavior needs pinning first. A known cause with a few-line fix needs no skill.

11. **Render the report.** Format per [§ 1 Output format](./reference.md#1-output-format). Post it in chat.

12. **Stop.** The report is the deliverable. The user may ask for a finding expanded, the dropped list, the next units with `continue`, or a finding reproduced with `reproduce <finding>`.

## Reproducing a finding

Only on `reproduce <finding>`, after the report. This is the one place the skill runs the target's code or writes a file. It applies to correctness findings; a scaling finding stays `predicted` and goes to the `performance` skill, which measures.

Run it only when all of these hold: the user develops this code, its dependencies are already installed, and its test command runs locally with no network, credentials, or shared service. If neither the conversation nor `git log` shows that the user develops this code, ask once; without a yes, treat the target as received.

1. Write the smallest failing test or script as a temporary file, placed where the repo's test runner picks it up.
2. Run it with the repo's own test command, narrowed to that file.
3. Post that one finding again with `reproduced` as its evidence, the command, and the line of output that shows the claimed behavior. If the run does not show it, post the finding as dropped, with the reason.
4. Delete the temporary file, so `git status --short` reads as it did before item 1.

Do not run a target the user received rather than wrote — a vendor drop, an acquisition, a third-party dependency, an unfamiliar clone. Its tests, build scripts, and install hooks are code its author controls, and running them hands that author the agent's files, credentials, and network; say so, and that reproducing it belongs in a sandbox. Never install dependencies to make a reproduction possible, and never run against a deployed service or a shared database.

---

## Reference

The report format, the invariant categories, the failure classes, the falsifier list, and the severity anchors live in [reference.md](./reference.md). Pull it in at the workflow steps that point there.
