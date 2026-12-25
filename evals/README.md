# Evals

Real tasks the harness carries out, measured, so that a change to it — a prompt, the cache, a
role's model, the workflow itself — can be compared with what it replaced on numbers rather than
impressions.

Each task brings its own small repository, so it never depends on the harness's history and stays
valid as the harness changes: what varies between two measurements is the harness alone.

## Running the evals

The default live evals use both provider APIs and incur charges. Export `ANTHROPIC_API_KEY`
(Claude) and `OPENAI_API_KEY` in the shell that launches the runner, or inject them as CI
secrets. The current shell session is enough. In Bash, these prompts hide the values and keep
them out of shell history:

```bash
read -rsp 'Anthropic API key: ' ANTHROPIC_API_KEY && echo
read -rsp 'OpenAI API key: ' OPENAI_API_KEY && echo
export ANTHROPIC_API_KEY OPENAI_API_KEY
```

The runner uses these keys for the roles' API requests. The judges never use them: they run on the
subscriptions the `claude` and `codex` command lines are logged into, so log both in once
(`claude`, then `codex login`). Grading then spends the subscriptions' usage, not API credits;
`--judges opus-sdk` or `--judges none` leaves out a judge whose subscription has run out, and
`--judges opus-llm,astra-llm` grades with the same judges on the model APIs, billed to the keys. The runner
does not load a repository `.env`
or include the exported keys in agent prompts. Keep credentials outside the task fixtures:
each fixture is copied into the workspace the agent uses. The offline suite
(`pnpm run test:evals`) needs no keys.

Before anything is paid for, the runner lists the models of every provider the chosen roles, and any judge on the model APIs, call,
which costs nothing, and stops with the reason when a key is missing or refused. It
names the key by its last four characters, so a key the shell still holds from before shows
there. `--skip-preflight` leaves the check out.

A run that fails prints why under its line, as `failed: <message>: <cause>`. A prompt that fails
before any call to a model ends its session there, so `session` does not wait out its pauses for
the same failure.

```sh
pnpm run evals -- --runs 3                     # every task, 3 runs each, the default roles
pnpm run evals -- --task event-log --profile anthropic
pnpm run evals -- --task bugfix --path agent --model anthropic:sonnet:high
pnpm run evals -- --task review-seeded --role reviewer=anthropic:sonnet:high
pnpm run evals -- --task session --path agent --model anthropic:sonnet:high --efforts low,high,low
pnpm run evals -- --runs 3 --effort-policy trivial:low,simple:medium,complex:high,very_complex:xhigh
pnpm run evals -- --task session --profile anthropic --cache-lifetime 1h
pnpm run evals:compare -- evals/results/<before> evals/results/<after>
pnpm run evals:compare -- evals/results/<before> evals/results/<again> vs evals/results/<after>
pnpm run evals:rescore -- evals/results/<one>  # the mutant score again, in kept workspaces
pnpm run evals:roles -- evals/results/<one>    # where each role's tokens went, per run
pnpm run test:evals                            # the tasks' own checks, offline, free
```

Results go to `evals/results/`, which git ignores. `--keep-workspaces` leaves each task's workspace where its `result.json`
says, in the system's temporary folder, to read what the agents left; `evals:rescore` scores the
mutants of a measurement again in them, when the way they are scored changes, without a model
call. Delete them when done.

## The tasks

| Task            | Kind   | What it measures                                                                                                                                                    | Cost              |
| --------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| `event-log`     | task   | An event log over an asynchronous storage: numbering without gaps, idempotent appends, failed writes, restart and following. Design, concurrency and failure paths. | A few dollars     |
| `bugfix`        | task   | A reported bug one line from its symptom: search, read, a small fix and a regression test.                                                                          | Cents             |
| `strict-lint`   | task   | Code whose tests pass but that fails `tsc` and the strict lint: the command loop that cost most in October.                                                         | Cents             |
| `big-docs`      | task   | A list endpoint whose rules are in one section of a 50 KB handbook, beside a deprecated look-alike: whether the agents search, or carry the handbook in every call. | Cents to a dollar |
| `session`       | task   | Three prompts that build on each other, six minutes apart, the session saved and restored between them: what a person's pauses cost through the cache.              | Cents, 15 minutes |
| `plan`          | plan   | The planner alone on `event-log`: the run stops when it asks to carry out its plan, and the judges check the plan against what it must cover.                       | Cents             |
| `review-seeded` | review | The reviewer alone on four versions of one change: one correct, three with a bug the visible tests miss.                                                            | Cents             |

`event-log` was called `complex` until 2026-12-23, and `docs/decisions.md` and `docs/learnings.md`
hold measurements under that name. The evals still read results saved under it, as `event-log`'s.

The kinds:

- **task:** `createLLMOrchestrator` carries out the prompts, unattended, with the repository's
  `test`, `typecheck` and `lint` as commands and required checks. Then the result is checked and
  graded. With `--path agent`, one agent of `createLLMAgent` carries them out instead, on the
  executor's provider, model and effort, with the executor's file tools and the same commands:
  told to run the checks, which nothing requires of it, and reviewed by no one. What a task costs
  and passes on each path is what the workflow buys.
- **plan:** the orchestrator plans and is stopped at "Carry out this plan?", so only the planner,
  and the explorers it sends, work.
- **review:** the reviewer `createLLMOrchestrator` builds, its model, instructions, tools and
  explorers included, gets each change in the prompt a phase's review sends, with the harness's
  own check results. Its `showChanges` finds nothing, since the change was not made through the
  harness; the prompt carries the diff, as a run's review does.

`plan` and `review-seeded` isolate one role each, so a cheaper model in that role shows its effect
there without paying for a whole task.

The roles run on the models of `--profile`, the three profiles `createLLMOrchestrator` offers.
`--model provider:model:effort` puts every role, and the agent of `--path agent`, on one model;
`--role role=provider:model:effort` puts one role on its own, after `--model`. Both go to
`createLLMOrchestrator`'s `roles`, and each run is priced at the models it ran on.

`--effort-policy complexity:effort,…` gives every role that runs an effort for tasks of each
complexity, `effortByComplexity`, and `role=complexity:effort,…` gives one role its own. A
complexity left out keeps the role's effort. Each prompt's complexity is in its task's
`complexities`, judged by hand with the descriptions the router's decider is given, so a measurement
of a policy does not depend on an estimate:

| Complexity     | Tasks                                      |
| -------------- | ------------------------------------------ |
| `simple`       | `bugfix`, `strict-lint`, each of `session` |
| `complex`      | `big-docs`, `review-seeded`                |
| `very_complex` | `event-log`, `plan`                        |

No task is `trivial`, but a policy for `simple` below the role's effort needs one for it too: left
out, it would keep the role's higher effort, and a policy whose effort falls is refused. Every run
is given its complexity, which changes nothing for a role without a policy. The roles of the
`default` profile have one of their own: `--effort-policy` replaces it, and a role given with
`--role` or `--model` has none. `--efforts` gives each prompt its effort, whatever the policy. Each
run's `efforts` in the summary say what each agent ran at.

## What a run gives

**Cost**, from the run's record (`onRecord`): every call's tokens by agent, a role or the
explorers it sent, priced at list prices from `lib/prices.ts`; and the share of the prompt read
from the cache. A call whose usage went unreported makes the cost unknown, not free. Each result
keeps its tokens by model, and `evals:compare` prices both sides with the table as it is when it
compares, so a change of a rate never reads as a change of the harness. Which calls are priced
as long prompts is decided when a run is recorded, from the table then: after a long-prompt
threshold is added or moved, measure the baseline again.

**Whether it passed**, for a task: the hidden tests, which the agents never see and which are
copied in only at the end, all pass; `test`, `typecheck` and `lint` pass on what the agents left;
and no forbidden pattern, such as `eslint-disable`, is in `src/` or `tests/`. The checks judge by
the task's own configuration: a run that changed or added a `package.json`, a TypeScript, ESLint,
Prettier or Vitest configuration gets it put back first, and does not pass.

**What an accepted solution costs**, over a task's runs: how many were accepted, as `2 of 3`, or
`0 of 3`, and every run's cost and time, the failed ones included, over the accepted ones. A
cheaper path that fails more often can cost more per solution.

**Quality**, graded by two judges, Claude Opus 5.5 and GPT-6 Astra, each called through its
provider's own agent SDK, the Claude Agent SDK and the Codex SDK, and never through the harness,
its tools or its prompts, so no change to the harness can change a grade. Each answers from the
prompt, in an empty folder, with only the variables a command line needs, on its subscription:
Opus with no tools, Astra with the read-only shell the Codex SDK cannot turn off, and no network.
Opus reads none of the user's settings. Astra reads the Codex home its login lives in, so the MCP
servers in its `config.toml` and its global `AGENTS.md` reach the judge too: keep that home free of
anything that should not grade.
Two families, so a result one favors because it writes like it shows as a disagreement. Each
judge sees the request, the rubric and the diff, never which configuration made it.

- A task's rubric scores each item 0, 1 or 2; the run's quality is the mean over items and
  judges, from 0 to 1. Only the rubric's own items count, each once, and one a judge left out
  scores 0.
- A plan's coverage is the share of its checklist the judges find covered, counted the same
  way. Whether the planner gave a plan at all is kept apart, with or without judges, so a run
  with no plan is a missing plan, not an unknown coverage.
- A review is correct when it approves the clean change, and rejects each seeded bug with
  feedback the judges agree names it; with no judge answering, it does not count as found. Recall is the bugs found; false alarms, the clean change
  rejected. A case whose reviewer failed rejected nothing: it fails the run, and raises no alarm.
  The clean change tests every point of its request, as its plan's done criterion asks; each
  change with a bug has the same tests but one, weakened so that it misses the bug.

**The agents' own tests**, for `event-log`: its mutants are the reference with one bug each,
swapped in for `src/eventLog.ts` one at a time and run against the tests the agents wrote. The
share of mutants they catch is how well those tests catch bugs. Only the tests that pass both on
the agents' own file and on the reference's, which every mutant copies, judge: a test of what
only the agents' implementation does, such as retrying a read the request never said could fail,
cannot tell a mutant from the reference. The result's `mutants.leftOut` names those, and a mutant
that makes any judging test fail, or not run, is caught. With no test left to judge, the score
is 0, and `mutants.baselineFailure` says on which file the tests failed, and how.

**How the agents worked together**, from the record: each role's rounds, counted from the
orchestrator's `workflowStage` events, questions, tool calls
and errors, command runs and failures, files read again after another agent read them, once per
agent and file, so paging and an agent's own re-reads do not count (with the read tools or
Claude's text editor), and a
**false approval**: the reviewer approved every phase, yet a hidden test or a check fails.

## Comparing two measurements

`evals:compare` reads two results' `summary.json` and applies one rule. A model does not answer
the same way twice, so a number only moves when the median after the change is past the whole
spread of the runs before it.

- **Cheaper:** the median cost is below every run before.
- **Worse:** a lower pass rate, fewer plans given, more false approvals, or a quality, coverage,
  recall or mutant score whose median is past the spread on its wrong side.
- **Unknown cost:** a run with any usage unreported, a step without tokens or a failed call whose
  end says so, has no cost, and cannot make a task cheaper.
- **The change works** when it is cheaper in at least two tasks and worse in none. Worse in any
  is a regression, whatever it saves.

It prints each side's acceptance too, as `2 of 3 accepted, $0.412 and 310 s per accepted
solution`, which the rule does not weigh: read it beside the verdict, above all when comparing two
paths or a cheaper model, which can save per run and lose per solution.

A side can be several measurements, with `vs` between the sides. They must have run the same
`src/`, by git, with the same roles, path and judges, and none with uncommitted changes in `src/`;
a task in a later one takes the place of the same task in an earlier one. So a task whose runs
failed for a reason outside the harness, such as a refused key or a computer that went to sleep,
is measured again alone instead of the whole baseline.

Measure the baseline first, three runs at least, to see the spread. `evals:compare` leaves a
task out of the verdict when either side has fewer than three runs, or none, and says so; a
measure, such as quality when the judges failed, moves only with three values a side.

## Which eval proves which change

| Change                                      | How to measure it                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What the workflow buys over one agent       | `bugfix` and `event-log` on both paths, every role and the agent on one model first, as `--path workflow --model …` against `--path agent --model …`, so a difference is the coordination's. Then vary one role's model alone with `--role`.                                                                                                                                                                                                                                  |
| A role on a cheaper model                   | The reviewer: `review-seeded` with `--role reviewer=…`. The planner: `plan`, then `event-log`, since a plan can cover the checklist and still leave the executor more to do.                                                                                                                                                                                                                                                                                                  |
| The cache across a person's pause (#185)    | `session` as it is, six minutes between prompts, against `session --pause-minutes 0`, the same session without pauses: what a pause costs, and what a new policy saves the user who comes back later and costs a quick session.                                                                                                                                                                                                                                               |
| An hour-long cache (#185)                   | Each measurement with and without `--cache-lifetime 1h`, or `--cache-lifetime reviewer=1h` for one role, on Anthropic: `session` as it is, where pauses pass five minutes, and `session --pause-minutes 0`, where they do not, so what the longer write costs a quick session shows too; then `event-log`, whose reviewer waits for the executor. Measured on 2026-12-16: the reviewer's cache held between rounds with five minutes, so an hour only made its writes dearer. |
| Changing the effort mid-conversation (#201) | `session --path agent --pause-minutes 0` with `--efforts`, such as `low,high,low`, against the same efforts all alike, such as `high,high,high`, on one model: the agent is built again before each prompt in both, so what differs is the change of effort, and the second and third prompts show what it costs through the cache. On each provider.                                                                                                                         |
| Effort by complexity (#201)                 | Measured on 2026-12-24, and the default since. Another policy: every task with `--effort-policy` against the roles as they are: cost and time per accepted solution, quality and, from `evals:roles`, each role's rounds.                                                                                                                                                                                                                                                     |
| The router (#17)                            | Its golden cases, in `router/`: selection alone first, one call a case; then `bugfix` and `event-log` end to end through the route it chose, against a fixed route and a route chosen by hand, its own cost and latency counted.                                                                                                                                                                                                                                              |

The harness's `Tokens` counts cache writes of every lifetime in one field. The evals price a
role's writes by the lifetime it was given: a role kept for an hour has its steps under
`model@1h`, priced at the hour-long write, twice the input price. Every mark of a call has the
role's lifetime, so its writes are all of one. Still to add: one held-out task from a real MiKode issue, started from the commit before
its fix, as #180 planned, to check that what improves on these small repositories improves real
work.

## The router's cases

`router/cases.json` holds what choosing among a consumer's agents and workflows must get right,
written before the router exists, in Spanish as the product's users write. Each case gives the
routes on offer, the conversation before the request, and which decisions are right: a route
among several acceptable ones, a question that tells two open jobs apart and then what is right
for the job chosen, or
`not_applicable` with nothing run after it. A case marked `writes: none` may only take routes that
leave the repository as it was.

The `coding-and-interviews` catalog adds an `interview-analysis` workflow to the coding routes:
the same interview request goes to it there, and is `not_applicable` with the coding routes alone,
so a new domain takes a catalog change, not a change to the router.

Most cases come in pairs that differ in one detail, such as "explain why it fails" against "fix
it", or "review" against "review and apply": a router that tells them apart reads the intent, not
words such as "error" or "review". A few are held out, kept from tuning the router's prompt and
run once at the end. Where one agent and the workflow are both right, both are accepted: which
one costs less per accepted solution is for the evals to say, not the case. `pnpm test` checks
that the cases hold together, and that they are scored as below.

`pnpm run evals:router` decides each case with the router's default decider, Jev, without running
the route: one call a case, two when it asks, billed to `TYPESAFE_API_KEY`. `-- --held-out` adds the
held-out cases. Jev also estimates how hard each request is, in the same calls, as
the router has it do by default, and the line shows it; `-- --without-complexity` leaves it out, to
compare how many are decided right, which the estimate must not change. The cases do not say how hard each one is, so that is read by hand. A question is answered with its first option. A case is right when the router
chose one of its routes without asking, asked with one option per job and then decided what the
job that option names accepts, or, without asking, ran no route because none fits. An ask case lists one job per
earlier request, in order, so the option chosen is tied to its job, not to whichever job happens to
accept the route. Each line shows the decision, its confidence and its
seconds, and, for a case with earlier requests, how likely the decider found each one and a new
request, which calibrating the thresholds at which the router asks takes. `router.json` keeps
every judgement. A case whose decision fails counts
as wrong, and is kept with its error. The results go to `evals/results/<time>-router/router.json`. Running `bugfix` and `event-log` through the chosen route
is still to come.

## A task's files

```text
tasks/<name>/
  task.json      what it is: kind, prompts, checks, and the files below
  repo/          the repository it starts from, over tasks/_base
  prompt*.txt    what the agents are asked
  hidden/        tests the agents never see, copied in at the end
  reference/     a solution, laid over repo: only the offline checks use it
  mutants/       versions of one file with one bug each
  rubric.txt     what the judges grade, one `id: item` per line
  checklist.txt  for a plan: what it must cover
  cases/         for a review: each change under review
```

`tasks/_base` holds what every repository shares: its `package.json`, `tsconfig.json`, ESLint
and Prettier configuration. A workspace links the harness's own `node_modules`, so a task
installs nothing.

`pnpm run test:evals` checks every task with no model: that it cannot be passed as it starts,
that its reference passes every check and hidden test, that every mutant is a real bug caught by
the hidden tests and by the reference's tests, and that every seeded bug fails a hidden test and
the clean change's tests while its own visible tests pass, as the clean change's do. An eval that fails these measures nothing. It takes minutes, since
it runs each task's tests, types and lint, so it stays out of `pnpm test`: run it after changing
a task, a runner, or what the orchestrator gives the evals, such as its roles' tools. The tests that
run a task's own tests or git in a workspace are part of it too. The metrics' tests, including
one that reads a real orchestrator's record over a faked SDK, take seconds and run in
`pnpm test`, so pre-push and CI catch a change to `src/` that stops an event they count.

## Adding a task

Give it a repository, a prompt, hidden tests and a reference, and make `pnpm run test:evals`
pass. Keep it independent of the harness's code and history, and keep its hidden tests about
what the prompt asks, so a different correct design passes them too.
