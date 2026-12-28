---
name: stacked-prs
description: "Split a change of more than about 400 production lines into stacked or chained PRs that keep each review focused. Trigger: large PRs, stacked PRs, review slices."
license: MIT
---

## When to use

When a planned PR, or a Build Flow feature's forecast or running count, passes about 400 changed lines of production
code, or when the user asks for stacked or chained PRs, review slices or less reviewer load.

## Rules

- About 400 changed lines of production code (tests and docs excluded) is a planning hint: above it, prefer to split, or
  say in the PR why one PR is better. When the target repository sets its own limit, that limit binds, counted its way,
  and going over it needs the exception its policy defines (for example `size:exception`).
- The budget shapes how work is **sliced**, never the code: never delete comments, blank lines, docs or tests, and never
  compress or restyle code to fit.
- Slice **once**, honestly. If no coherent split puts every slice under budget, keep the best coherent split and
  report the final count and why.
- Each PR should be reviewable in about **60 minutes or less**.
- One deliverable unit per PR, with its tests and docs.
- Every PR states where it starts and ends, what it depends on, what follows and what is out of scope.
- Every child PR shows a dependency diagram with the current PR marked `📍`.
- In a feature-branch chain, open a draft, do-not-merge tracker PR; child #1 targets the tracker branch and each later
  child targets its immediate parent.
- A diff showing other slices' changes is a base bug: retarget or rebase until only this slice appears.
- Never mix strategies once the user chose one.

## Decisions

| Situation | Action |
|-----------|--------|
| Up to about 400 production lines and focused | One PR. |
| Over that and each slice can land alone | Stacked PRs to main. |
| Over that and the feature must come together before main | Feature-branch chain with a tracker. |
| Generated, vendored or migration diff that cannot split | One PR that says why; ask for the exception when the repository's limit requires one. |
| No coherent split fits after one pass | Deliver the best split and explain the overage; ask for the exception when the repository's limit requires one. |
| Build Flow already set `delivery strategy` and `chain strategy` | Follow them before the next commit or PR. |

## Steps

1. Estimate changed lines and find the independent units.
2. Ask for a chain strategy when none is set and the work will be split.
3. Create branches and PRs with that strategy only.
4. Add the Chain Context section to each PR, keeping the repository's PR template.
5. Verify each PR alone: CI, tests, docs or manual checks, rollback scope and a clean diff.
6. Keep the tracker PR draft and unmerged until every child is reviewed and integrated.

## Result

Report the strategy, the PR order, the current PR's boundary, the dependency diagram, the review budget
(production additions plus deletions, or the repository's own count), the verification plan and the reason for any overage.

## References

- [references/chain-details.md](references/chain-details.md): strategy comparison, branch layouts, PR body section,
  commands and reviewer guidance.
