# pi-extensions

Extensions for the [Pi coding agent](https://pi.dev), packaged as one Pi package.

| Extension | What it does |
|---|---|
| [`plan-gates`](extensions/plan-gates) | GPT quality gates around [`@narumitw/pi-plan-mode`](https://www.npmjs.com/package/@narumitw/pi-plan-mode): a final verification wave (F1–F4) defined for each plan by default, a GPT review of the plan, and a GPT review of the work after the plan is implemented. |

## Install

```bash
pi install git:github.com/StephanMeijer/pi-extensions
```

Update to the latest `main`, then run `/reload` or restart Pi:

```bash
pi update git:github.com/StephanMeijer/pi-extensions
```

## plan-gates

The gates are modelled on the approval gates of [oh-my-openagent](https://github.com/code-yeongyu/oh-my-openagent):

| Gate | Checks |
|---|---|
| F1. Plan compliance audit | Every step, change and "must not" in the plan was implemented as planned. |
| F2. Code quality review | The repository's own lint, typecheck and test commands pass, the code follows local conventions, and the risks specific to the change are handled. |
| F3. Real manual QA | The implementer actually ran the QA scenarios and showed output that matches the expected results. |
| F4. Scope and ideal-state fidelity | The user got what they asked for, and nothing outside the requested scope changed. |

### What happens

**When the agent submits a plan** (`plan_mode_complete`):

1. **Verification wave.**
   - If the plan has no wave section yet, four GPT runs, one per gate and in parallel, write F1–F4 and append them to the plan.
   - If the section's recorded plan hash no longer matches the plan body, one GPT run updates the existing gates, keeping items that still apply.
   - Otherwise there is no GPT run, so edits made to the wave itself survive.
2. **Plan review.**
   - Each submission of a plan that has not been approved yet is reviewed by GPT. Blocker and major findings block the submission and go back to the agent, which revises and resubmits.
   - The round limit counts the blocked reviews of one draft, or of one session for inline plans. After 5, Pi asks you before each further round. Without an interactive UI (print or RPC mode), it does not ask and treats the round as declined.
   - The count resets when a plan is approved or when you decline another round.
   - If GPT fails, or you decline, the plan goes through unreviewed, with a warning. If you cancel the run while the wave or review is running, the submission is blocked instead.
   - Defining the wave can fail, for example when GPT is unavailable or the plan would exceed pi-plan-mode's size limit. The plan then goes on without it, with a warning.

**After the agent implements the plan** (when its run settles):

- Four reviewers, one per gate, check the work in parallel. They see the plan, the implementation transcript, and the git diff against the commit recorded when implementation started (or against `HEAD` when none was recorded). Files that already had uncommitted changes at kickoff are listed, because the diff includes those earlier edits too.
- Gaps go back to the agent. For each one, it either fixes it or argues with evidence why not; reviewers accept specific, evidence-backed arguments and reject vague ones.
- Follow-up rounds of an open wave re-run only the gates that have not approved yet. After 5 automatic rounds, Pi asks before each further round. Without an interactive UI, it stops verifying that plan instead.
- A reviewer that cannot run is reported and retried after the agent's next run; it never blocks the agent, and a wave never passes while one of its gates has not approved:
  - If another gate rejected in the same round, the gaps go back to the agent as usual.
  - If no gate rejected, the round is recorded as incomplete.
  - If every reviewer in the round failed, Pi only warns, and no round is recorded.
- `/verify` never asks. It continues an open wave, or starts a fresh one with all four gates after a passed or stopped wave. With no plan kickoff in the session, it falls back to the latest submitted plan.

### Commands

| Command | Effect |
|---|---|
| `/plan-review on\|off\|status` | Turn the plan review on or off, or show its state. |
| `/plan-review wave on\|off` | Turn the verification wave definition on or off. |
| `/verify [now\|on\|off\|status]` | Run the post-implementation review now (default), or turn the automatic review on or off. |

The switches live in memory, start as on, and reset whenever the extension loads, including on `/reload`.

### What is sent to the model

GPT runs as separate `pi -p` processes with read-only tools (`read`, `grep`, `find`, `ls`). Depending on the step, they receive the plan, your messages from the session, git status and diff excerpts, and excerpts of the implementation transcript, including tool arguments and output. All of it goes to the configured provider (`openai/gpt-6.2-sol` by default), and those excerpts can contain sensitive content. To turn steps off, use `/plan-review off`, `/plan-review wave off` and `/verify off`.

### Requirements

- Pi with `@narumitw/pi-plan-mode`, and the configured model available in Pi.
- `pi` on `PATH`.
- git, and npm (or the package manager configured in Pi), which Pi's git install runs.

Tested with Pi 1.10.0 and pi-plan-mode 0.66.2.

### Configuration

The model, thinking level and round limit are constants at the top of [`extensions/plan-gates/gpt.ts`](extensions/plan-gates/gpt.ts).

### Known issues

- On a changed plan, the wave update runs before the round-6 question, so declining that round still costs one GPT run.
- In inline (read-only) plan workflows, a blocked submission does not show the agent the generated gates, so the next submission writes them from scratch with four runs.

## Development

```bash
npm ci
npm run typecheck
```

CI runs the same typecheck on every pull request and push to `main`.

## License

[MIT](LICENSE)
