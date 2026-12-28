# Checkpoint

An outside review for high-risk work. `factory check` owns the risk tier, the frozen change, the one correction and
the seal; follow its results and never decide them yourself.

- After an authorized implementation and before reporting it done, run `factory check assess --json` from the
  repository (`--base-ref <ref> --committed-only` for a committed range; `--cwd <repo>` for another repository, only
  with the user's explicit authorization). Raise a known high-risk change with `--escalate-item <1-6>
  --escalate-reason "<line>"`; never lower a tier, and never infer low risk from a failed assessment.
- Review only when `due` is true or the user asks, and only on the user's yes to this change. A no continues under
  normal policy, and a change the user left unreviewed stays so. **When a review is due or asked for, load the
  `checkpoint-review` skill and follow it.**
- When the repository has the commit gate, before every commit you make load that skill and follow its "Commit gate"
  section. The gate needs no consent question.
- The user controls it with `factory check mode on|off|status`. It is on by default; an explicit "off" always wins.
  When the user asks to stop using it, run `factory check mode off` without arguing. While it is off, start and offer
  no reviews; never switch it on or off yourself.
- An approved seal is information, never permission to commit, push, merge or release.
