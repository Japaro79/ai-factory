---
name: check-defects
description: "Work a defect fix end to end with Checkpoint: approved issue, reproduction, one cause per PR, flow evidence and line budget. Trigger: defect fix, bug fix PR, regression fix."
license: MIT
---

## When to use

When fixing a defect that will go through public collaboration (an issue and a PR). This skill guides the work; it
grants no authority to approve issues, label, review, accept exceptions or merge.

## Rules

- Check the user's Checkpoint switch first (`factory check mode status`). When it is off, start no reviews and claim no
  approval: follow the repository's normal policy and report Checkpoint as off.
- Before implementing, require an approved issue when the repository's policy asks for one, and a clean reproduction on
  the current default branch. Check existing PRs for overlap or conflict; stop or narrow stale claims.
- Group by cause: one issue and one PR (or one explicit stack) per independent cause and rollback boundary. Split
  independent causes; never merge a superseded or conflicting line of work.
- List every user flow the issue or PR claims, with entry point, mode, environment, expectation and negative controls.
  Each CLI or lifecycle flow gets one truthful black-box journey, or a real end-to-end run on the actual runtime when a
  test bench cannot represent it. A synthetic stand-in never proves another runtime.
- Map impact with CodeGraph first, work in a dedicated worktree, and write behavior-first tests. Run every formatter or
  generator that changes files before the Checkpoint review.
- Forecast the authored change before editing. About 400 changed lines of production code (tests and docs excluded) is a
  planning hint: above it, prefer a stack, or say why one change is better and continue. A limit set by the target
  repository's own policy still binds.
- Only with Checkpoint on: review the exact change through `factory check`, keep its one correction inside the same
  review, and let the repository's normal policy decide delivery.
- Get independent read-only validation only when the change names a high-risk item, as Build Flow says. Validation never
  edits code; its findings mean a new change to review.
- Communicate humanely and with evidence. Labels and workflow metadata belong to maintainers and are never evidence of
  blame.

## Decisions

| Situation | Action |
|-----------|--------|
| Checkpoint off | Normal policy; report it off; no review or approval claimed |
| Issue gate or reproduction fails | Wait, stop or narrow, with evidence |
| Independent cause or rollback | Its own issue and PR line |
| A test bench fits / does not fit | Bench journey / real end-to-end run; never a stand-in |
| Forecast over about 400 production lines | Prefer a stack, or say why not and continue; the repository's own limit binds |

## Steps

1. Check the switch, approval, PR conflicts and the reproduction on the current default branch.
2. Name the cause and rollback boundary, isolate a worktree, map code, tests, docs, distribution and registration.
3. List flows and controls; add failing tests and the smallest correction.
4. Normalize, check the budget, run the tests and record each flow's exact change, command, scenario and result.
5. Review with Checkpoint, validate read-only when a high-risk item applies, and give the verdict, the evidence and one
   humane next step.

## Result

`checkpoint_mode`, `issue_pr`, `cause`, `user_flows`, `journey_evidence`, `changed_line_budget`, `tests`, `rollback`
and `open_decisions`: which lines of work are approved, superseded or conflicting; every flow, negative control and
proof; production additions plus deletions with any stack or exception; test results; the independent rollback; and
the decisions still open for maintainers.

## References

None; the repository's current policy is the authority.
