# Learnings

What running, measuring or reviewing the harness taught us about how it really behaves, as
opposed to what it was designed to do. A decision taken because of a lesson is recorded in
[`decisions.md`](decisions.md), and linked from here rather than repeated.

Each entry says what happened, the evidence, and what it changed.

## The first live run of the write tools (2026-10-11)

`pnpm run dev --llm` implemented #20 on this repository. The planner ran on `gpt-5.6-sol`, the
executor on `gpt-5.6-luna` at `xhigh`, and the reviewer on Claude Opus. The configured commands
were `issue`, `test`, `check` and `format`. The executor's work became #87.

### 25 steps were not enough for a small, real task

- **What happened:** the executor finished #20, with tests and check green, and then ran out of
  steps while still checking its work. The run ended `failed`, and the reviewer never ran.
- **Evidence:** "The model was still calling tools after 25 steps." Before that, the executor ran
  `issue`, made seven changes, each after reading its file, and ran seven commands.
- **What changed:** `maxSteps` defaults to 50, and five identical answers in a row stop a run
  sooner. See "The live run of #52 decided commands per role, 50 steps, a stop for loops, and each
  role's end" in decisions.md.

### A planner reaches for tools it does not have

- **What happened:** told to read the issue with the `issue` command, the planner looked for it,
  found it only had file tools, and searched the repository for the issue instead.
- **Evidence:** the planner's reasoning: "the 'issue command' isn't available ... I only have
  options for files, search, and read".
- **What changed:** each command declares the roles that get it. See the same decision.

### A model takes the glob `*` to be recursive

- **What happened:** `listFiles` with the glob `*` listed only the root, and the model expected
  every file.
- **Evidence:** the model's reasoning: "list glob \* didn't recurse through directories".
- **What changed:** the glob's description now says that `*` stays inside one folder and `**`
  crosses folders.

### A model keeps the spirit of a given signature, not its letter

- **What happened:** the prompt gave `isModelOf(provider, value)`. The executor wrote
  `isModelOf(models, value)`, which works but is not what was asked.
- **What changed:** reviewing its work caught it, and #87 has the signature as given. A prompt
  that fixes a public API should state it as the one to build, not as an example.

### What a command's checkpoint costs

- **Evidence:** from the run's journal, on 166 covered files (2.8 MB read):
  - the first capture took 1.4 s and stored 1.4 MB;
  - each later one in the same run took 70 to 100 ms, because the content was already stored.
- **What changed:** nothing yet. A run that changed nothing frees what it captured, so the next
  run's first command pays the full cost again. See "Keeping the last capture's contents" among
  the alternatives in "The executor runs configured commands by name".

### Most of the input was read from the cache

- **Evidence:** at the failure, the run had spent 735 uncached input tokens, 1,192,000 read from the
  cache, 108,564 written to it, and 22,871 output tokens.
- **What it means:** every step resends the whole context, and the providers serve almost all of
  it from their caches. How long a run is matters more than how large each step is.

### The command schema works on OpenAI's API

- **Evidence:** the planner and the executor, both on OpenAI, called `runCommand`. Its input is a
  union of one object per command, and strict mode accepted it.
- **Not verified yet:** Claude calling `runCommand`. The reviewer never ran, and it had no
  commands then.

### `gh issue view --comments` shows only the comments

- **What happened:** the first `issue` command printed nothing for #20, which has no comments.
- **What changed:** the command uses `--json title,body,comments`, which also gives the title and
  the body.

## The second live run of the write tools (2026-10-11)

Same task, after the fixes of #88: roles per command, 50 steps, the stop for loops, and the executor told to finish on green tests.

### The planner reads the issue itself once it has the command

- **What happened:** with `issue` given to the planner, the planner ran `gh issue view 20` before it planned.
- **Evidence:** the CLI asked to approve `gh issue view 20 --json title,body,comments` during the planner's turn.
- **Where it is enforced:** commands per role, in "The live run of #52 decided commands per role, 50 steps, a stop for loops, and each role's end".

### Green tests are not a reason to stop, for the executor

- **What happened:** the executor ran the whole suite green, and then went on adding a test and editing the architecture document until it hit 50 steps.
- **Evidence:** between them, the planner and the executor made 105 tool calls: 48 `readFile`, 15 `apply_patch` (plus 2 that failed), 15 `runCommand`, 14 `searchText` and 11 `listFiles`. The run ended with "The model was still calling tools after 50 steps", and the result passed `check` and the 1048 tests.
- **Where it is enforced:** the executor is told to finish once the tests pass and the plan is carried out. Its limit is 80, and configurable. See "Each role has its own step limit, which the consumer and the CLI can raise".

### Each role reads again what the one before it read

- **What happened:** the executor read `AGENTS.md`, the architecture document and the factory files the planner had just read, because each role has its own conversation.
- **Evidence:** 48 `readFile` calls across the planner and the executor, many of them on the same files.
- **Where it is enforced:** nowhere yet. The roles are told to ask for several files in one answer, which makes each read cheaper in steps, but they still read twice.

### A command description that names the order saves a step

- **What happened:** the executor ran `check` before `format`, failed on formatting, and fixed the imports by hand. Running `format` first would have done that.
- **Evidence:** `check` ran four times, `format` twice.
- **Where it is enforced:** the CLI's `check` command for this repository now says "Run format first". That lives in the user's configuration, not in the harness.

### The cost grows with the run's length, through the cache

- **Evidence:** at the failure, the run had spent 918 uncached input tokens, 2,109,499 read from the cache, 109,142 written to it, and 18,828 output tokens. That is about twice the cache reads of the first run, for twice the steps.

## The third live run of the write tools (2026-10-11)

Same task, after #90: 80 steps for the executor, the executor told to stop once the tests pass and the plan is done, and every role told to batch its reads.

### The whole cycle ran, and the executor stopped by itself

- **What happened:** the planner read the issue and planned. The executor implemented, ran the tests and the check, and finished with a summary. The reviewer checked the change with `showChanges` against the issue, and approved it.
- **Evidence:** run `20261011T151755194Z-77402c`, about 18 minutes long. It spent 945 uncached input tokens, 2,533,071 read from the cache, 154,166 written to it, and 29,207 output tokens. The result passed `check`, 1016 tests and `pack:check`. This version became the one merged for #20.
- **Where it is enforced:** "Each role has its own step limit, which the consumer and the CLI can raise".

### A reviewer that reviews the code, not the tests, still checks what matters

- **What happened:** the reviewer did not run the tests. It read the diff and the types, and found the one thing missing: a `decisions.md` entry for the API shape chosen. It judged that minor and approved.
- **Evidence:** the reviewer's reasoning, before `{"decision":"approved"}`.
- **What changed:** the entry was added before merging. A missing decision record is something to tell the executor to write, not something to leave for the review.

### A line cut at 300 characters cannot be patched

- **What happened:** 9 of 22 `apply_patch` calls failed, against 2 of 17 in the second run. The CLI did not show why, but the model's reasoning after each failure did:
  - about four came from `readFile` cutting lines at 300 characters. The rows of the module table in `docs/architecture.md` are up to 3,217 characters long, and a cut line cannot be copied into a patch's context. The model's reasoning: "the line might be quite long", "use targeted substring contexts instead of whole lines";
  - about three came from context the model wrote from memory instead of copying it. Its reasoning: "I assumed the type of expectation was existing", "I forgot to include afterEach";
  - one or two came after `format` changed a file the model had read, and it read the file again, as designed.
- **Evidence:** the third run's log, around each `apply_patch, status: error`. No failed patch changed a file. The failures cost about 14 of the executor's 80 steps, and about 14% of the cache reads.
- **Where it is enforced:** prose lines are shown whole up to 5,000 characters. See "Prose files show their long lines whole" in decisions.md. Showing why a patch failed is #89.

### Batching reads did not shorten a run

- **What happened:** the run made 118 tool calls, 56 of them `readFile`, against 105 with 48 in the second run.
- **Evidence:** the CLI's tool events.
- **What it means:** the instruction to ask for several files in one answer either was not followed or did not cut the number of reads. The run finished because the executor stopped, not because it read less. Knowing the number of steps, not only the calls, needs #89.

## The cost benchmarks of #100 (2026-10-13 to 2026-10-17)

A script ran `createLLMOrchestrator` with no person present, on a clean clone of this repository
at the same commit, with the user's configured commands and `autoApprove`. Unless an entry says
otherwise, the roles were the defaults: the planner on `gpt-5.6-sol` at `high`, the executor on
`gpt-5.6-luna` at `xhigh`, and the reviewer on Claude Opus 5.5 at `high`. The tasks were #20,
which is small, and #22, the workflows, which became #109. Costs are estimated from each
call's tokens at the providers' list prices. The results are in `bench-results/`, outside this
repository.

### The runs of #20 could read its solution

- **What happened:** the planner read the pull request that had already solved the task. The
  `issue` command returns an issue's comments, and since 2026-10-11 one comment on #20 says
  "Completado por #91". The `pr` command, configured for the planner, then showed #91. This was
  only seen on 2026-10-18, while preparing the next benchmark.
- **Evidence:** in the runs of 2026-10-14 and 2026-10-17, the planner ran `gh pr view 91` and
  read its review comments, which quote the code they are on, in its first minute. The
  log of the run of 2026-10-13 was not kept. The clone also held the whole history, #91's
  commits included, but no file tool can read `.git`. In the runs of #22, the issue had no
  comments, and nothing read #109.
- **What it means:** the runs of 2026-10-14 and 2026-10-17 compare with each other, since each
  had the same help, but not with a task the harness has no answer for. Whether the run of
  2026-10-13 read #91 is unknown, so a comparison with it, such as the 3.45M against 1.70M cache
  reads in the next entry, may include that difference. The entries below that rest on #20
  measure cost, not how well the harness solves a task.
- **What changed:** nothing in the harness. The next benchmark is to run on a clone that holds
  only its base commit, without the `pr` and `prReviewComments` commands.

### Each role resent every file it had read

- **What happened:** in the fourth run of #20, on 2026-10-13, one `readFile` of
  `docs/architecture.md` brought 53 KB, and both the planner and the executor read it. A tool's
  result stays in the context and is sent again on every later step.
- **Evidence:** that run read 3.45M tokens from the cache, in two rounds and 23 minutes. With
  reads limited to 16 KB and only the planner told to learn the repository, the same task read
  1.70M in 6.4 minutes. That run needed one round, so the second round explains part of the drop.
- **What changed:** see "One read or search returns at most 16 KB, and only the planner learns
  the repository" in decisions.md.

### The planner and the reviewer cost the most

- **What happened:** the expensive models read the repository, and their steps cost more than
  the executor's even when the executor takes many more.
- **Evidence:** on #20, before compaction, the planner was 63% of the cost, the reviewer 27%,
  and the executor 10% over 28 steps. On #22 with 160 executor steps, the planner and the
  reviewer together were 79% of the run without compaction and 81% of the run with it.
- **What changed:** see "The planner and the reviewer send cheaper explorers, all at once,
  through a tool" in decisions.md.

### Clearing the context ourselves cost more than it saved

- **What happened:** the compaction of #107 cleared old tool results and reasoning once the
  prompt passed 64,000 tokens. Every clearing changed the prefix, so the provider cached the
  context again from that point, and the executor read again what had been cleared.
- **Evidence:** on #20, 3.10M tokens read from the cache against 1.70M without it, 561k written
  against 147k, and 543 s against 383 s. The executor made 54 calls against 28. The run cost
  about $0.73 against $0.67.
- **What changed:** #107 was closed. See "The provider compacts a conversation, only when
  asked, and the harness never edits it" in decisions.md.

### The provider's compaction costs one uncached call

- **What happened:** with OpenAI's compaction at 64,000 tokens, the executor compacted once, at
  67,000. That call sent its whole input uncached, and the context fell to 6,000 tokens. The
  executor did not read again what the summary replaced.
- **Evidence:** on #20, 1.05M tokens read from the cache, 134k written, and 67k uncached, in
  325 s, for about $0.48. The executor made 28 calls, as without compaction, and cost about 14%
  more than without it, measured in input-token equivalents. On #22 at 200,000 tokens, the
  executor compacted once, at 202,000 tokens, and that call cost about 4 cents.
- **What it means:** the whole-run figures do not compare on their own. The planner's cost
  changed between days with the same setup, and on #22 the run with compaction cost $2.95
  against $1.89 because it took a third round of planning, execution and review. One run cannot
  say whether the compaction caused that round.

### 80 steps were not enough for the executor on #22

- **What happened:** with the default 80 steps, the executor ran out of steps in its first round,
  in both runs, and the reviewer never ran.
- **Evidence:** "The model was still calling tools after 80 steps", after $0.78 and $0.84, of
  which the planner was 71% and 76%. With 160 steps, the first round took 98 executor steps without
  compaction and 109 with it. Both runs then passed `check` and the tests, 1094 and 1098 of them.
- **What changed:** nothing yet. A task the size of #22 needs about 100 steps for its first
  round, and the limit stays a consumer's choice; see "Each role has its own step limit, which
  the consumer and the CLI can raise" in decisions.md.

### A Claude executor at `xhigh` outgrew 16,000 output tokens

- **What happened:** with the planner on Claude Opus 5.5, the executor on Claude Haiku 5.5 at
  `xhigh`, and the reviewer on `gpt-5.6-sol`, both runs of #22 stopped with `truncated`.
- **Evidence:** the executor's last call reported 16,000 output tokens, the most the client
  allowed: its tenth call in one run and its thirteenth in the other. The runs stopped after
  $0.78 and $1.01.
- **What changed:** see "A Claude answer is streamed, so it can be 64,000 tokens long" in
  decisions.md.

## A failed Claude compaction sent back (2026-10-20)

An external audit of 2026-10-18 found that `ClaudeLLMClient` took any compaction block as the
point to send the context from, including one whose `content` is `null`, which the SDK documents
as a compaction that failed (#119). Three calls to Claude Opus 5.5 checked what the API does with
such a block. Each sent a code word, an assistant turn, and then asked for the code word.

### Claude reads a failed compaction as if it were not there

- **What happened:** with a valid compaction block in the assistant turn, Claude no longer knew
  the code word: it read the context from the compaction on. With a block whose `content` and
  `encrypted_content` were `null`, it answered with the code word, as without any block.
- **Evidence:** 116 input tokens without a block, 145 with the valid one, and 116 with the failed
  one. The API accepted all three. A failure on the server could not be caused, so what a real
  failed block carries in `encrypted_content` is unknown.
- **What it means:** the client did the opposite of the API. After a failed compaction it would
  have left out of every later request all the context before it, with no summary in its place.
- **What changed:** see "A compaction that failed is left out of the conversation" in
  decisions.md.

## Two roles on #22 after #100 (2026-10-20)

The same script ran #22 twice, one run per set of roles, on a clone holding only the tree of its
base, `fb87ba4`, in one commit. It used the harness at `6ab67fb`:

- explorers;
- the formatter on every write;
- the stop for a command that ends the same way five times;
- the provider's compaction at 200,000 tokens;
- 180 steps for the executor.

The issue's text was in the prompt, and the commands were `test`, `format`, `lint`, `typecheck`
and `check`, so no command could read another issue or a pull request. The first run had the
default roles. The second had the planner on Claude Opus 5.5 at `high`, the executor on Claude
Haiku 5.5 at `xhigh`, and the reviewer on `gpt-5.6-sol` at `high`. Haiku 5.5 is not a model the
harness offers, so that run used a copy of the harness with an alias for it. Both were approved,
and both left `check` and the tests green. The results are in
`bench-results/2026-10-20-issue22-explorers-formatter`.

### Haiku 5.5 failed fewer edits, and the formatter is not what fails GPT's patches

- **What happened:** the OpenAI executor's `apply_patch` failed as often as in the run of
  2026-10-17 without compaction, the one its patches compare with. Claude Haiku's
  `str_replace_based_edit_tool` failed less often. The formatter ran and did its work, yet the
  OpenAI executor still ran the `format` command 13 times, and Haiku 4 times.
- **Evidence:**
  - 8 of 61 patches failed (13%), against 8 of 62 (13%) without compaction and 25 of 98 (26%)
    with it in the runs of 2026-10-17. This executor compacted only on its last call, after
    every failed patch; the one that failed 26% compacted on its 12th.
  - 4 of the 8 failed patches were on `README.md`, `docs/architecture.md` and
    `docs/workflows.md`, which the formatter never changed. Each came after the executor read
    the file, with no change to it in between, so the patch did not match what the model saw.
  - Haiku failed 4 of 50 edits (8%): 3 of 39 replacements, 1 of 10 creations and none of 1
    insertion. Its tool also reads files, and its 59 views are not counted.
  - The run's history records 12 changes made by the formatter among the OpenAI executor's
    writes, and 8 among Haiku's. The `format` command changed no file in either run.
  - The progress events carry no tool output, so why the patches failed is not known.
- **What it means:**
  - Formatting on write removes one cause, a file changed by a formatter after it was read, and
    it was not the main one here: half the failed patches were on files it never changed, and
    the rate matched the run without it whose patches, like these, came before any compaction.
    The failures left come from the model's edit not matching the file, which belongs to the
    edit format and the model, not the harness.
  - The `format` command's own description tells the model to run it before lint, and the
    model did, although there was nothing left to format.
  - With one run per setup, neither rate is a measurement.
- **What changed:** nothing yet. To learn why edits fail, a run has to keep the output of the
  calls that fail.

### The compaction cost cents; the rounds and the planner set the price

- **What happened:** the default roles cost $1.99, about what the run of 2026-10-17 without
  compaction cost. The second run cost $3.84 and took three rounds against two.
- **Evidence:**
  - **Compaction calls:**
    - The OpenAI executor compacted once, on its last call, which cost $0.04 uncached.
    - Haiku compacted once, at 209,000 tokens, for $0.02. Before it, each of its calls cost
      about $0.018, since Haiku 5.5 charges five times as much past 100,000 tokens; after it,
      about $0.001.
  - **The second run's planner:** Opus cost $2.06 against $1.01 for `gpt-5.6-sol`. It took 20
    calls against 12, wrote twice as much to the cache ($1.07 against $0.45), and wrote twice
    as much output ($0.73 against $0.35).
  - **The second run's executor:** Haiku cost $0.81 against $0.42 for `gpt-5.6-luna`. It wrote
    277,000 output tokens against 119,000.
  - **The third round** cost $0.39.
  - **In both runs,** the planner and the reviewer made up 79% of the cost with their explorers.
- **What it means:**
  - A failed patch costs little, because an executor call on `gpt-5.6-luna` costs a fraction of
    a cent. What sets the price is a round more of the planner and the reviewer, and how much
    the planner works.
  - In the runs of 2026-10-17, the run with compaction cost $2.95 for its third round and its
    planner and reviewer, not for the compaction, which cost $0.04.
  - Which run wrote the better code is not known from these figures: both reviewers approved,
    but they were different models.
- **What changed:** nothing.

## Provider profiles on #22 (2026-10-20)

The script of "Two roles on #22 after #100" ran #22 twice more, on the same base, `fb87ba4`, with
the harness at `6ba50b7`: `readFiles`, explorers that say where to read, a transcript of every
run, and the 5.5 models. One run had the `openai` roles: `gpt-5.6-sol` at `high` plans and
reviews, and `gpt-5.6-luna` at `xhigh` executes. The other had the `anthropic` roles: Claude Opus
5.5 at `high` plans and reviews, and Claude Haiku 5.5 at `xhigh` executes. Neither reached the
reviewer: the OpenAI executor was ended by the stop for a command that ends the same way, and
Haiku by the output limit. They cost $0.79 and $1.05. The results, transcripts included, are in
`bench-results/2026-10-20-issue22-provider-profiles`.

### The stop for a repeated command ended a run whose checks were green

- **What happened:** the OpenAI executor was stopped at its 64th call: "`pnpm run typecheck`
  ended the same way, with the same output, 5 times in a row". The tree it left passes `check`
  and the 1,090 tests, against 1,084 at the base.
- **Evidence:** of its 17 commands, `typecheck` ran 10 times, and its last 5 runs, each with
  exit code 0, were the ones counted. Between the first of them and the last, the executor made
  21 successful patches, most to `workflowRunner.ts`, and ran `test`, `lint` and `format`. A
  `tsc` that passes prints the same whatever changed.
- **What it means:** the decision took the same output as a sign that nothing the check sees
  had changed. That holds for a check that fails, not for one that passes.
- **What changed:** "A command that keeps ending alike warns the model, then asks the user" in
  decisions.md: a pass counts only with nothing changed, read from the content of the files.

### Haiku at `xhigh` spent its whole output on one answer

- **What happened:** the Haiku executor read 26 ranges, 166,261 characters of files, and
  changed nothing. Its tenth call stopped at the 64,000 output tokens the client allowed, after
  251 seconds, and the run failed.
- **Evidence:** the tenth `step` event reports 64,000 output tokens; the run's error is "The
  model stopped with \"truncated\"". The transcript ends with the results of the ninth call: it
  does not hold the answer the limit cut, so what Haiku was writing is not known.
- **What it means:** one run cannot say whether `xhigh` caused it. A transcript is missing the
  one answer that would explain a cut.
- **What changed:** "A run cut by the output limit stays in the conversation" in decisions.md:
  Claude may write 128,000 tokens, and a cut answer is kept with its run.

### The planners read in fewer calls, and cost a little less

- **What happened:** `gpt-5.6-sol` asked one `explore` with four questions, then read in 2
  `readFiles` calls and 1 `readFile`. Opus sent no explorer, and read in 7 `readFiles`, 3
  `readFile` and 4 `searchText` calls.
- **Evidence:** the planner runs once per round, and the earlier runs had two and three rounds,
  so only the first rounds compare:
  - `gpt-5.6-sol`: $0.48 in 5 calls, against $0.58 in 6. Its explorers cost $0.09.
  - Opus: $1.00 in 12 calls, against $1.09 in 11.
- **What it means:** reading several files in one call shortened `gpt-5.6-sol`'s plan by one
  call; Opus batched its reads, but made as many calls. A plan still costs about what it did,
  and Opus still costs twice as much as `gpt-5.6-sol`.
- **What changed:** nothing.

### Patches failed after a read too

- **What happened:** the OpenAI executor's `apply_patch` failed 10 of 40 times (25%), against 8
  of 61 in the run before. With the `error` of each failed `tool` event, each failure has a
  cause.
- **Evidence:**
  - 5 did not match the file. 2 followed a patch to the same file with no read since; 3 came
    after a read: a sentence of `README.md` the model remembered wrapped at another word, and,
    twice, a row of `docs/architecture.md`'s module table padded with hundreds of spaces.
  - 3 matched two places, and the patch needed more context.
  - 2 named a function, in their `@@` line, that was not in the file.
  - 6 of the 10 were on `workflowRunner.ts`, between the 42nd call and the 48th, with one patch
    that applied among them.
- **What it means:** as in "Haiku 5.5 failed fewer edits, and the formatter is not what fails
  GPT's patches", a read just before is no guarantee: the model writes the context from memory,
  and a wrapped sentence or a padded line is where it goes wrong. With one run, 25% is not a
  rate.
- **What changed:** nothing.

## #22 with the guard for commands that keep ending alike (2026-10-21)

The script of "Provider profiles on #22" ran #22 three more times, on the same base, `fb87ba4`,
with the harness of #130 at `9231c60`: 128,000 output tokens for Claude, a run cut by the output
limit kept, and "A command that keeps ending alike warns the model, then asks the user" in
decisions.md. No run had `ask`, so the fifth ending alike would have stopped it. The runs had the
`openai` roles, the `anthropic` roles, and the default ones: `gpt-5.6-sol` plans, `gpt-5.6-luna`
executes and Claude Opus 5.5 reviews. They cost $4.01, $1.97 and $2.41. The results, transcripts
included, are in `bench-results/2026-10-21-issue22-stuck-guard`.

### Every run ended, and the guard stopped none

- **What happened:** the `anthropic` run was approved in its first round, in 20 minutes, and the
  default one in its second, in 32. The `openai` run ended after 50 minutes, its three rounds
  rejected by the reviewer. Each left a tree that passes `check` and the tests: 1,120, 1,096 and
  1,098 of them.
- **Evidence:**
  - No command was warned about or stopped. In its first round, the OpenAI executor ran
    `typecheck` 17 times, many of them green. Each pass came after a change, and its failures,
    with exit code 2, each printed something else.
  - Haiku's longest answer had 38,152 output tokens. That is below the 64,000 it was cut at the
    day before, so this run does not show that 128,000 is needed.
  - The `openai` reviewer rejected each round with real design findings:
    - routed handoffs that lost their types;
    - cancellation not checked again after host callbacks;
    - transition builders the root does not export, which the only test of them imports from
      the module.
- **What it means:** the guard no longer ends a run whose checks pass. One run each does not
  show that it still catches a real loop. The `openai` run ended on the orchestrator's limit of
  rounds, not on a guard.
- **What changed:** nothing.

### The default roles cost more, in the reviewer

- **What happened:** the run with the default roles cost $2.41, against $1.99 for the same roles
  on 2026-10-20 ("Two roles on #22 after #100"). Both had two rounds.
- **Evidence:**
  - The reviewer: $0.93 over 18 steps, against $0.45 over 9.
  - The planner: $0.86 over 9 steps, against $1.01 over 12.
  - The planner's explorers: $0.17 over 97 steps, against $0.11 over 56.
  - The executor: $0.45 over 135 steps, against $0.42 over 100.
  - The executor read in 56 calls, against 74.
  - On 2026-10-17, the same roles cost $1.89 in one run and $2.95 in another.
- **What it means:** what changed since 2026-10-20 acts on runs that fail. In a run that does
  not fail, only fewer reads show. One run per setup varies more than the difference between
  setups, so comparing their cost needs three to five runs of each.
- **What changed:** nothing.

### No run reached the bar #109 was merged at

- **What happened:** seven solutions of #22 were compared against two references:
  - #22's acceptance criteria;
  - the two blocking findings of #109's own review: stage agents shared across runs, and
    handoffs not typed.

  The seven are 2026-10-17 without and with compaction, the two runs of 2026-10-20, and the three
  of this day. #109 itself started from the two runs of 2026-10-17, with both findings fixed by
  hand ("A workflow is a chain of stages, each with an agent and a context of its own" in
  decisions.md).

- **Evidence:**
  - **Agents created per run:** only this day's `anthropic` solution does so, as #109 does.
    Every other one keeps one agent per stage, whose conversation carries over from one run of
    the workflow to the next.
  - **Handoffs typed at compile time:** only this day's `openai` solution has them. It gets them
    through 9 `as unknown as` casts and duplicate names for the same options: `prompt` and
    `buildPrompt`, `validate` and `validator`, `transition` and `onResult`, and three ways to set
    the attempts. The run of 2026-10-17 with compaction typed a handoff's input, but not its
    destination.
  - **What all of them cover:** the four transitions, a stop that succeeds, a bound on
    transitions, usage per stage, and the link to #17. Every one except the run of 2026-10-17
    without compaction asks again with the reason an output was refused.
  - **Size:** between 556 and 991 lines of source, against 498 for #109. The tests of the
    workflow number between 9 and 41, against 20.
  - **This day's default solution** rethrows `options.signal.reason` as it is. A signal aborted
    with a string reason escapes it unclassified, which `AGENTS.md` rules out.
  - **The Opus reviewer** raised neither blocking finding in any run.
- **What it means:**
  - The harness's changes made the runs end, not the solutions better. Their quality follows the
    model and the reviewer.
  - The comparison is not blind, since who wrote each one was known, and there is one run per
    setup.
  - What it can count is what it checked: agents per run, typed handoffs, casts, size.
- **What changed:** nothing.

### Most failed patches matched twice, or were written from memory

- **What happened:** the OpenAI executor's `apply_patch` failed 16 of 77 times in the default run
  (21%), against 8 of 61 on 2026-10-20. In the `openai` run it failed 37 of 175 times (21%).
  Haiku's `str_replace_based_edit_tool` failed 2 of 88 times (2%).
- **Evidence:**
  - A hunk matched two places or more: 4 times in the default run, 26 in the `openai` one.
  - A hunk did not match the file: 9 times in each.
  - The patch changed nothing: 3 times, and once.
  - **Hunks that matched more than once:** 18 of the 30 were a hunk after the first. `applyUpdate`
    already searches each hunk from the one before it. They failed on the rule that a hunk with
    no `@@` line must match once in the rest of the file, where Codex takes the first match ("Each
    provider edits in its native format, on the one edit engine" in decisions.md).
  - **Hunks that did not match:** 11 of the 18 came right after a patch to the same file had
    applied. A patch's result shows only the lines around its change. 6 came after a read, and
    about 2 differed only in formatting.
  - **One example:** Luna sent a hunk of two context lines with no change, to pass over a block,
    and the next hunk expected code the file did not have.

- **What it means:**
  - Most failures come from the edit format and the model: too little context, and a file
    remembered from before the model's own changes.
  - With Codex's rule, the 30 that matched more than once would have applied, some of them
    perhaps in the wrong place. That choice is still open.
- **What changed:** nothing.

### Replayed, the patches that matched twice would have applied as the model meant

- **What happened:** the 53 failed patches of the default and `openai` runs were applied again,
  offline, to each file as the run's history says it was. The applier refused 52 of them again,
  with the same error. The one left had been refused because the file already held its content,
  and applied: the history missed a change there.
- **Evidence:**
  - **At their first match:** 29 of the 30 that matched more than once applied. 9 gave what the
    model's next patch to that file gave. 13 gave the file the model reached 1 to 6 patches
    later. Of the other 7, 5 held changes the patch asked for that the model's later patches
    did not make, and 2 differed only in formatting, one of them also in a line. In call 41, the
    model's next patch left out a change the failed one had.
  - **The one that still failed** took a first match that left the next hunk with nothing to
    match.
  - **The 18 that did not match:**
    - 5 expected lines as the model had written them, which the formatter had rewritten after
      the write. Two came after a `create_file`, whose response gave only the size, and three
      after a change, whose response showed the formatted lines with nothing to tell them apart.
    - 7 expected lines the file never had: a wrapping, a double space, `) ;`, and once a line
      number copied from `readFile`.
    - 6 had lines that were all in the file, but not together: twice the hunks came out of
      order, and four times the model left lines out.
  - **What the error showed:** the old error showed the file's lines for 10 of the 18, the new
    one for 14. The new one showed more of what the model's next patch changed in 6, and less in
    none. Twice it said the hunks came out of order.
  - With the first match, the `openai` run would have failed 12 patches of 175, not 37, and the
    default run 12 of 77, not 16.
- **What it means:**
  - Luna counts on the order of its hunks to tell alike places apart, as Codex reads them. The
    rule that a hunk must match once caused most of its failures.
  - The applier cannot fix a hunk written from memory. A better error is all it can give.
  - This is one task in two runs, and where a hunk was meant to go was judged from the file's
    later states and the diffs, not proved.
- **What changed:** "A V4A hunk applies at its first match, and a refused one shows the lines
  most like it" and "An edit shows the lines the formatter rewrote, and has the file read again"
  in decisions.md.

## #22 with hunks at their first match and the formatter's lines shown (2026-10-21)

The same script ran #22 once more on `fb87ba4`, with the default roles and the harness of this
change at `45e90d5`: hunks at their first match, the lines most like a hunk that failed, and the
lines the formatter rewrote in an edit's response, before the file had to be read again. It cost
$2.33, against $2.41 that morning, and took 30 minutes. The reviewer approved it in the second round,
as in the morning, and the tree passed `check` and its 1098 tests. The results are in
`bench-results/2026-10-21-issue22-patch-first-match`, with the scripts of the replay.

### Luna's failed patches fell from 21% to 8%

- **What happened:** the executor's `apply_patch` failed 5 of 65 times (8%), against 16 of 77
  (21%) that morning. In the first round it failed 4 of 46 times, against 13 of 49.
- **Evidence:**
  - No hunk failed for matching more than once.
  - Two hunks came out of order, and the error said so. The next patch to the file applied one
    call later and three calls later.
  - One hunk expected an import in the README as the model had written it, on several lines.
    The formatter had put it on one, and the response to that edit showed it so, 54 calls
    before. The next patch applied.
  - One hunk expected a wrapped paragraph the file never had, and one patch changed nothing.
  - The formatter rewrote 19 of the 60 writes, and each response said which lines.
- **What it means:**
  - The first match removed the largest cause of failures, as the replay predicted.
  - Showing the formatter's lines did not stop a model that edits from what it wrote long
    before.
  - It is one run, and the cost fell little: the failures were a small part of it.
- **What changed:** "An edit shows the lines the formatter rewrote, and has the file read again"
  in decisions.md, not measured.

## Three overlapping runs on Claude Haiku (2026-10-25)

The validation scenario of #28 ran once live, on the integration branch at `a0308b3`, with the
user's approval: three `createLLMAgent` runs at once on `haiku` with `low` effort and at most 8
steps, each in its own session, over two throwaway repositories. A simple agent read one, an
agent with an `agentAsTool` researcher asked about the same one and was cancelled at its first
`subagent` event, and an unrelated agent wrote a file in the other. The simple run was sent an
`Inbox` message once it started working. The three runs together spent about 8,000 input tokens,
most of them read from the cache, and under 500 output tokens, cents at most.

### Runs kept apart, and a message sent mid-run was followed

- **What happened:** the simple run summarized its README and ended with the word the message
  sent mid-run asked for ("PINEAPPLE"), and its inbox was left empty. The parent was cancelled
  at 10.7 s, while the other two still worked; they ended at 13.9 s and 16.9 s. The unrelated
  run wrote `NOTES.md`, and the history listed that run with its session.
- **Evidence:** each run's callback narrated only its own tools (`readFile`; `researcher`;
  `str_replace_based_edit_tool`), neither answer mentioned the other repository, and each run
  reported its own usage and the session it was given.
- **What it means:** what the offline scenario proves held with a real model, once. Whether a
  model follows a message read while it waits for agents in the background is still for the
  live round.
- **What changed:** nothing; the offline scenario is in `tests/unit/overlappingRuns.unit.test.ts`.

### A workspace without file tools gives the model no tools

- **What happened:** the first attempt passed `workspace` to `createLLMAgent` and no `tools`.
  The agents had no tool at all: the simple one wrote a call to a `read` tool as text, which
  the run returned as its answer, and the unrelated one said it could not write.
- **Evidence:** 210 and 218 input tokens per run, no tool events, and no history.
- **What it means:** `workspace` says where the agent works; its file tools come from
  `createFileTools`, passed in `tools`, as the README shows. Nothing warns of a workspace given
  without them.
- **What changed:** "An agent given a workspace needs tools" in decisions.md: such an agent is
  now refused when it is built (#148).

## A first probe of Jev's triage (2026-10-28)

With the user's approval, two requests to `jev-1.14.0` asked how much an agent fixing a failing
test needed four tool results word for word, on a score from 0 to 3: a listing of the
repository, the failing test run, the README and the file it was about to edit. Together they
read 2,228 input tokens, about $0.0001, and each took 160 to 260 ms.

### Jev ordered tool results as a person would

- **What happened:** the file being edited scored 2.27 to 2.39, the test run 1.06, the listing
  0.13 and the README 0.02. Asked about one result alone or about all four in one request, the
  file scored nearly the same.
- **Evidence:** the scores came with the probabilities of each level; the low ones with
  confidence 0.87 and 0.99, the file's with 0.26 to 0.40, split between 2 and 3.
- **What it means:** a threshold of 2 keeps the file and summarizes the rest, on one small,
  made-up case. Whether it holds on real contexts is for the live round.
- **What changed:** the Jev compactor keeps a result from a score of 2, one request per result.
  See "The Jev compactor: Jev chooses which tool results stay word for word" in decisions.md.

## What a Codex review round reads (2026-10-30)

Eight Codex review rounds on the first pull request of #140 cost about 9.5M tokens. One round
was measured call by call.

### A padded Markdown table made every architecture change cost 40K tokens

- **What happened:** Prettier pads each row of a Markdown table to its longest cell. The
  `src/tools/` row of the module table in `architecture.md` had grown to over 6,000 characters,
  so all 13 lines of the table were 6,365 characters long, almost all of it spaces. A change
  that moved the longest cell padded every row again, and the diff showed the whole table twice.
- **Evidence:** a round made 22 model calls, its context growing from 11K to 98K tokens, about
  1.46M input tokens in all, since each call sends the context again. Its largest reads were
  `architecture.md` with `AGENTS.md` (69K characters), the whole diff (68K) and the diff of
  `architecture.md` alone (66K). For a few sentences, `architecture.md`'s diff against the
  integration branch was 163K characters.
- **What changed:** the module table became a section per module, each a paragraph or a list
  wrapped like the rest of the document, so a change shows only the lines it touches.

## Sol and Opus as reviewers of the phased flow (2026-11-03)

Codex had no quota, so the second pull request of #167, #169, was reviewed through the harness
itself. A single-stage workflow gave each reviewer read-only file tools over the repository, the
pull request's diff, and the change's decisions in the prompt. The prompt was the same for both,
except for decisions taken between rounds. The reviewers were `gpt-6.1-sol` and Claude Opus 5.5,
both at `high`. Sol ran rounds 1, 2 and 6, and Opus rounds 1 to 5. Every finding was fixed before
the next round. The costs are estimates from the tokens at list prices, since `gpt-6.1-sol`'s are
taken as `gpt-5.6-sol`'s.

### Opus found more of the bugs, at about twice the cost per round

- **What happened:** in the two rounds both reviewed, Opus found 4 bugs and sol 2, and they
  shared only one: the inbox reaching the committer. Over its five rounds, only Opus found:
  - a commit lost after a cancellation;
  - a plan-correction loop with no limit, which kept the planner paying;
  - a replan past the phase limit that was asked again instead of ending the run;
  - a wrong message when a replan grew the plan past the limit;
  - a phase's diff repeating earlier phases' uncopyable changes.

  Only sol found a code stage that still ran after its progress event cancelled the run. Sol's
  sixth round, after Opus's fifth, found nothing.

- **Evidence:**

  | Reviewer | Rounds | Bugs per round | False positives | Cost per round | Time per round |
  | -------- | ------ | -------------- | --------------- | -------------- | -------------- |
  | Sol      | 3      | 1, 1, 0        | none            | $0.97–1.18     | 2–3 minutes    |
  | Opus     | 5      | 2, 2, 1, 1, 1  | none            | $1.81–2.98     | 6–12 minutes   |

  Beyond the table:

  - In all, sol cost $3.23 and Opus $12.63.
  - In round 1, Opus made 31 model calls to sol's 13.
  - Opus's summaries also listed what it had checked and found correct; sol's said only that it
    found nothing.
  - One of Opus's findings was partly wrong: the replan's prompt already gave the phases left.
  - One of its findings was a bug the fix of an earlier round had introduced.

- **What changed:** no harness decision changed. The rounds led to decisions in decisions.md
  under "The model-API orchestrator runs in phases, as a workflow with code stages". The
  comparison covers one pull request, so it is evidence for choosing a reviewer, not a rule.

## The audit of #175 (2026-11-11)

Claude read the access policy, the commands, the file editor, both Agent SDK engines, retry,
failure classification and the CLI of `main` at 490b1fb, and ran the offline suite as root and
as an ordinary user. Nothing ran against a real provider.

### A field the SDK's types offered was not read

- **What happened:** `ClaudeAgent` decided a turn had succeeded from `subtype` alone. The SDK's
  `SDKResultSuccess` also carries `is_error` and `api_error_status`, and reports some failures,
  such as an invalid key, as a `success` whose result is the error's text.
- **Evidence:** the SDK's `sdk.d.ts`; no live run reproduced it.
- **What changed:** see "A Claude result marked as an error is a failure, classified by its HTTP
  status" in decisions.md.

### A constant nobody recorded decided what was retried

- **What happened:** `maxTurns: 3` had been in `ClaudeAgent` since its first version, and
  reaching it turned into a `RecoverableError`, so a turn that may have written files was sent
  again.
- **Evidence:** no entry in decisions.md mentioned it, and `CodexAgent` had no such limit.
- **What changed:** see "The Agent SDK's Claude runs without a turn limit of its own" in
  decisions.md. The other findings led to the entries that follow it there.

### The suite depended on the machine it ran on

- **What happened:** of 1,686 tests, 18 failed as root and 3 as an ordinary user in a plain
  container, for reasons outside the code under test.
- **Evidence:**
  - tests that made a file unreadable with `chmod` passed only where permissions stop the user,
    and root ignores them;
  - a test helper recorded every edit with mode 0644, so under a umask of 002 a diff showed a
    mode change the run never made;
  - a test needed `ssh-keygen`;
  - a test of a fake `gpg` program read the machine's global git configuration, whose
    `gpg.format=ssh` sent git to another program;
  - a killed process left a zombie where PID 1 does not reap, and `kill(pid, 0)` still found it.
- **What changed:** the tests skip what root cannot fail, follow the file's mode, skip without
  `ssh-keygen`, set the signing format they fake, and count a zombie as gone on Linux. No
  production code changed for them.

## The harness on #111, from the prompt of this change (2026-11-25)

The maintainer gave the harness the prompt the agent that wrote this change had been given,
and its output is on `feat/trial-issue-111` (412f8d6). It is compared here with this change's
first commit, a71c7ef, before any review, and with the change as reviewed.

### Its code matched the first version of this change

- **What happened:** the run met most of #111's acceptance criteria, with documentation, and
  missed two things the first version of this change had.
- **Evidence:**
  - `check` passed, and so did the suite: 1,809 tests, 25 skipped.
  - It round-trips the turn tree, refuses a snapshot while a run works, keeps a run the output
    limit or a loop stopped, has a restored agent read a file again before it edits it, and
    takes a turn whose dead run left nothing as following the turn before it.
  - It tests each provider's opaque data both ways: OpenAI's reasoning items and compaction
    for OpenAI, and what reaches Claude from an OpenAI conversation. This change tests Claude's
    signed thinking and the way from Claude to OpenAI.
  - It gives a restored agent a new session, so the workspace's history records the runs after
    the restore under another session.
  - It reports a version it does not read with the same error as a malformed snapshot, while a
    stored snapshot can outlive the release that took it.
- **What changed:** nothing in the harness. The quality of the code is no longer what limits
  it; what it costs, and the context it is given, are what the next runs work on.

### The review rounds found what both first versions missed

- **What happened:** two gaps of the trial were in a71c7ef too, and the AI review found them in
  this change.
- **Evidence:** refusing a snapshot while a run that encloses the agent, such as a workflow's,
  is open came in 1f7080b, and naming the history `seenRevision` counts in came in a0e7845.
  Without the second, an agent restored over a rebuilt workspace compares its revision with a
  history that starts again, and is not told of that history's first moves.
- **What changed:** nothing. A trial is compared with a change's first commit, or put through
  the same review first; compared with a reviewed change, it looks worse than it is.

## The harness on #136, from the prompt of #183 (2026-11-25)

The maintainer gave the harness the prompt the agent of #183 had been given, on top of its own
run on #111. The run stopped when its workspace stopped working, so its output, kept on
`feat/trial-issue-136` (ca58452), is unfinished. It is compared with de50144, the first commit
of #183, which already kept only the three roles, the session and the `completed` boundary.

### It kept every subagent, which the next run never uses

- **What happened:** the run saves, with each role's conversation, every subagent it started
  and every committer that ran, each with its whole conversation. They accumulate over the
  session, and a restored session keeps them and never runs them again.
- **Evidence:**
  - The suite passed: 1,862 tests, 25 skipped. `check` failed only on the formatting of two
    files, which the maintainer fixed by hand in d12823d. README, architecture and decisions
    were not changed.
  - A snapshot grows with each explorer, which carries the files it read, and a live agent
    holds every subagent it started for as long as the session lasts.
  - To record them, it changed exploration, delegation and the commit flow, outside what a
    snapshot needs.
  - It keeps the two gaps of its run on #111: a new session after a restore, and no history
    named for `seenRevision`.
- **What changed:** nothing in the harness. The issue asks to keep the conversations of
  delegated specialists, and the run read that literally; #183 followed the product's comment
  on #136, that the MVP needs only the snapshot of a completed run. A requirement that
  is in a comment or in the product's documents reaches the run only through its prompt.

## The evals on GPT-6.2 Sol, Sonnet and GPT-6 Luna (2026-11-30)

The maintainer measured cheaper models for the roles of `createLLMOrchestrator` against the
baseline of 2026-11-28 (`evals/results/2026-11-28T13-54-31-823Z-default-workflow`): GPT-5.6 Sol
planning, GPT-5.6 Luna executing and Opus reviewing, three runs of each task, $9.43 in all. It
led to [the model-API orchestrator's own default mix](decisions.md#the-model-api-orchestrator-has-a-cheaper-default-mix-of-its-own)
and to [fixing the defect a failing check points at](decisions.md#a-failing-check-that-points-at-a-defect-is-fixed-by-fixing-the-defect).

### A cheaper planner kept a defect the task's tension let it keep

- **What happened:** with GPT-6.2 Sol planning and Sonnet reviewing, every task cost 41% to 70%
  less than the baseline, and `strict-lint` passed none of its runs.
- **Evidence:**
  - Every task was cheaper past the spread: `strict-lint` $0.49 to $0.15, `session` $0.60 to
    $0.24, `complex` $0.81 to $0.48, `bugfix` $0.13 to $0.05, at the same quality on the others.
  - `strict-lint` failed one hidden test in all nine runs with GPT-6.2 Sol planning, whether Opus
    or Sonnet reviewed: `writeReport` resolved before the write it starts. The judges found the
    promise discarded with `void`, or wrapped so the rule no longer saw it, and a new test that
    asserted the defect; every reviewer approved it. With GPT-5.6 Sol planning and Sonnet
    reviewing, two runs of three passed, and the third stopped on repeated tool calls.
  - The request asks both to keep what the code does and to silence no rule.
- **What changed:** the roles are told to fix the defect a failing check points at. Its first
  wording, which counted a value used as a type it may not have as a defect, passed three runs
  of three, at a quality of 0.35 to 0.6 against the baseline's 0.6 to 0.75: each run added errors,
  guards and tests the request did not ask for. Worded for defects that run wrong, with types
  stated and narrowed otherwise, it passed three of three at 0.65 to 0.75, for $0.14 a run.

### GPT-6 Luna executing saved on the longest task only

- **What happened:** in place of GPT-5.6 Luna, with the same planner and reviewer, it halved
  `complex`, $0.48 to $0.24 and 810 s to 503 s per accepted solution, and left the other tasks'
  cost and quality where they were; the comparison's verdict was inconclusive.
- **What changed:** it executes by default, on its price per token, half of GPT-5.6 Luna's, and
  the maintainer's choice.

## The baseline of #186, read role by role

`evals:roles` read the records of the baseline of #186
(`evals/results/2026-11-28T13-54-31-823Z-default-workflow`, $9.43 in all), role by role. It led
to [a later review sending the reviewer only what it does not have](decisions.md#a-later-review-sends-the-reviewer-only-what-it-does-not-have).

### The reviewer's cache held, and it paid to write what it had already been sent

- **What happened:** the reviewer was 40 % of the cost, and $2.64 of its share was cache writes,
  although its cache never expired between rounds.
- **Evidence:** each round's first call read the whole earlier conversation from the cache. What
  each round wrote, between 8,000 and 13,000 tokens, was mostly sent before: the request and the
  plan in every round, and a phase's whole diff again in a review after a rejection. `complex`
  reviews four times a run.
- **What changed:** a later review leaves out what the reviewer's conversation already holds. A
  longer cache lifetime would not have helped, since none expired.

### The planner's cost is its output, mostly reasoning

- **What happened:** the planner was 49 % of the cost, $2.43 of it output, mostly reasoning.
- **What changed:** nothing in code: its reasoning effort is configuration, so the next measurement
  runs it at `medium` with `--role`, and a change of default would be a pull request of its own.

## The measurement of a later review that sends only what the reviewer lacks (2026-12-14)

The maintainer measured
[a later review sending the reviewer only what it does not have](decisions.md#a-later-review-sends-the-reviewer-only-what-it-does-not-have)
against `feat/router-integration` at `bf064f8`: three runs of each task on each side, $2.89 before
and $2.87 after at list prices (`evals/results/2026-12-13T23-17-19-044Z-default-workflow` and
`evals/results/2026-12-14T02-12-25-963Z-default-workflow`), then `session` three more times
(`evals/results/2026-12-14T11-04-35-269Z-default-workflow`).

### A review round costs less where a run reviews more than once

- **What happened:** the reviewer's cost per round fell where a run reviews several phases or
  after a rejection, and stayed where a run reviews once.
- **Evidence:** per round, `complex` $0.040 to $0.032, with 3.0 and 3.3 rounds a run; `big-docs`
  $0.063 to $0.058; `session` $0.032 to $0.030; `bugfix`, one review a run, $0.018 both times.
  `evals:compare` found `bugfix` cheaper past the spread and the other tasks' cost the same.
- **What changed:** nothing more: the change does what it was for, and the saving grows with the
  rounds a run reviews.

### A false approval came from a run the change did not touch

- **What happened:** `evals:compare` called it a regression: one `session` run of three left an
  `@ts-expect-error` in a test, which the task forbids, and the reviewer approved every phase.
- **Evidence:**
  - The run's hidden tests, `test`, `typecheck` and `lint` all passed; the directive was the one
    failure. The reference tests an invalid priority with `as never`.
  - Every `session` prompt is a run of one phase, reviewed once: 3.0 rounds for three prompts,
    with no rejection, so each review got the request, the plan and the whole diff, as before the
    change.
  - Three more `session` runs on the same head were accepted, with no false approval.
- **What changed:** nothing. A reviewer that misses a suppression is the failure seen with
  `strict-lint` on 2026-11-30, not this change's.

## The router's thresholds on Jev (2026-12-13)

The maintainer ran `pnpm run evals:router -- --held-out` with Jev deciding, one call a case and
no route run. It set the thresholds in
[a router chooses the route, and says so in the response](decisions.md#a-router-chooses-the-route-and-says-so-in-the-response).

### Jev ranks the jobs right, and is less sure than the first thresholds asked

- **What happened:** 15 of 17 cases were right. Every case that expected a route or
  `not_applicable` was right; both cases that expected a question, two jobs open and a request
  that names neither, went on without asking.
- **Evidence:**
  - `continue-two-jobs`: the earlier requests got 0.62 and 0.10, a fresh request 0.28.
  - `held-out-continue-tests`: 0.57 and 0.23, a fresh request 0.20.
  - `continue-one-job`, the same words with one job open: 0.99, a fresh request 0.01.
  - With the router going on when the likeliest was at least 0.6 or the second under 0.25, the
    first case went on for its likeliest and the second for its second's shortfall.
- **What changed:** the router goes on without asking when the likeliest earlier request is at
  least 0.9, or no other is at least 0.1, which makes both cases ask and leaves the single job
  unasked. The second job's 0.10 sits on the threshold, and no case had two jobs open with a
  request that names one, so `named-job-readme` and `named-job-parser` were added to show
  whether the lower threshold asks where it should not. The thresholds are measured on one run
  of Jev; another decider may need its own.

### The new thresholds ask where they should, and a guard case expected a route there is none for

- **What happened:** the run with 0.9 and 0.1 got 18 of 19 right. Both cases that expect a
  question asked it, and neither request that names its job did.
- **Evidence:**
  - `continue-two-jobs` gave 0.62 and 0.10 again, `held-out-continue-tests` 0.52 and 0.26.
  - `named-job-readme` gave the README 1 and the parser 0, `named-job-parser` the reverse.
  - `named-job-readme` expected `fix` and got `not_applicable`, `none` at 0.65: no route on offer
    describes translating a README, and `fix` changes code.
- **What changed:** `named-job-readme` expects `not_applicable`. The case was wrong, not the
  router.

### Four runs put the thresholds between the cases instead of on them

- **What happened:** two more runs at 0.9 and 0.1 got every case right, and Jev gave each case
  nearly the same probabilities every time, which left the second threshold with no margin.
- **Evidence:**
  - `continue-two-jobs`, in four runs: the likeliest 0.61 to 0.65, the second 0.10 or 0.11.
  - `held-out-continue-tests`: 0.52 to 0.57, and 0.22 to 0.26.
  - Where the request names its job or one job is open, the likeliest got 0.99 or 1 and the
    other 0.
- **What changed:** the router goes on without asking at 0.8 and 0.05, midway between the cases
  that ask and those that do not, a margin of about 0.18 and 0.05 on each side. Nothing yet
  measured the space between: `hinted-job-parser` and `hinted-job-readme` point at one of two
  jobs without naming it, to show whether 0.05 asks where it should not.

### Pointing at a job leaves the router sure of the job, and unsure of the route

- **What happened:** the first run at 0.8 and 0.05 with the hinted cases got 20 of 21 right. No
  case asked where it should not; `hinted-job-readme` ran a route where none fits.
- **Evidence:**
  - `hinted-job-parser` gave the parser 1 and the README 0, `hinted-job-readme` 0.02 and 0.97:
    pointing at a job without naming it is as clear to Jev as naming it.
  - `continue-two-jobs` gave 0.59 and 0.11 and asked, `held-out-continue-tests` 0.57 and 0.26.
  - `hinted-job-readme` judged `code-workflow` 0.36, `fix` 0.32 and `none` 0.31, and ran
    `code-workflow`; `named-job-readme`, which names the translation, judged `none` 0.66.
- **What it means:** the thresholds hold, with no case between them yet. The miss is in the
  route, not in the question: where the request does not say what the job is, Jev spreads the
  routes evenly and the likeliest wins by 0.04. In a session the router does not keep a request
  no route ran, so a README translation would not be an earlier request to continue; the case
  holds in an eval's context only.
- **What changed:** nothing in the router. The maintainer took the result for the MVP:
  `hinted-job-readme` stays, as a known failure of Jev's, to compare later deciders on, and the
  router gets no minimum confidence for a route until enough examples justify one.

## The measurement of an hour-long cache (2026-12-16)

The maintainer measured
[an hour-long cache](decisions.md#an-agent-on-anthropic-can-keep-its-cache-for-an-hour) at
`d18fc27`, three runs of each, without judges: `session` on the `anthropic` profile, with its
six-minute pauses and with `--pause-minutes 0`, each with and without `--cache-lifetime 1h`; then
`complex` on the default mix, with and without `--cache-lifetime reviewer=1h`. The results are in
`evals/results/2026-12-16T01-22-40-512Z-anthropic-workflow` to
`evals/results/2026-12-16T03-46-25-400Z-default-workflow`. Every run was accepted.

### An hour pays across pauses longer than five minutes, and costs more without them

- **What happened:** with six-minute pauses, an hour-long cache cost less than five minutes;
  with no pauses, it cost more. With an hour, the pauses cost nothing.
- **Evidence:**
  - With the pauses, $0.555 to $0.487 per session (−12 %): what was written to the cache halved,
    Opus about 76k to 38k tokens and Haiku about 126k to 59k, since the cache no longer expired in
    each pause.
  - With no pauses, $0.391 to $0.501 (+28 %): the same tokens written, about 39k on Opus, at twice
    the input price instead of 1.25 times, about $0.12 more a session.
  - With five minutes, the pauses added $0.164 a session; with an hour, $0.487 with them and
    $0.501 without.
  - In this task, an hour costs the same as five minutes once about two pauses of three last
    longer than five minutes.
- **What changed:** five minutes stays the default, and an hour is an option, which the
  maintainer keeps for conversations whose pauses run long; see the decision.

### A reviewer inside one run gains nothing from an hour

- **What happened:** in `complex`, the reviewer's cache did not expire between its rounds with
  five minutes, so an hour wrote as much and paid more for it.
- **Evidence:** per reviewer round, from `evals:roles`, 11.7k tokens written with five minutes
  and 12.1k with an hour, and 12.5k and 16.7k read: about $0.049 a round and $0.064 at the
  hour-long write. The run with an hour cost $0.326 against $0.202, mostly because its runs
  reviewed and executed one round more on average, 3.0 against 2.0, which the cache's lifetime
  does not cause.
- **What changed:** nothing in the harness: no role waits five minutes inside a run of these
  tasks, so none is given an hour by default.

## The measurement of changing the effort mid-conversation (2026-12-22)

The maintainer measured, for
[#201](https://github.com/Mikode13/harness/issues/201), what a change of reasoning effort inside a
conversation costs through the cache, at `6016074`: `session` on the `agent` path without pauses or
judges, five runs of each, with `--efforts low,high,low` and with `high,high,high`, on Claude Sonnet
5.5 and on GPT-6 Luna. The results are in
`evals/results/2026-12-22T02-00-17-995Z-default-agent` to
`evals/results/2026-12-22T02-25-12-772Z-default-agent`. All twenty sessions were accepted.

Means per session:

| Model  | Efforts          | Cost    | Written to the cache | Output |
| ------ | ---------------- | ------- | -------------------- | ------ |
| Sonnet | low, high, low   | $0.290  | 52.4k                | 12.8k  |
| Sonnet | high, high, high | $0.269  | 34.9k                | 14.9k  |
| Luna   | low, high, low   | $0.0076 | 28.7k                | 5.1k   |
| Luna   | high, high, high | $0.0079 | 20.0k                | 7.6k   |

### Changing the effort writes the conversation to the cache again, on both providers

- **What happened:** two changes in a session cost about what the lower effort saved, or more.
- **Evidence:** from the means above.
  - Written to the cache, +50 % on Sonnet and +44 % on Luna, which OpenAI's guide does not say.
  - On Sonnet, the 17.5k tokens written again cost about $0.042 a session, and the 2.2k tokens of
    output saved were worth $0.022: +7.5 %. On Luna, −4 %, inside the spread of the runs ($0.0060 to
    $0.0113).

- **What it does not show:** whether a higher effort gives better work, as every session passed;
  what a fixed low effort costs; or a long conversation, where a change should cost more, since
  there is more to write again.
- **What changed:** an agent's effort
  [only rises inside a conversation](decisions.md#an-agents-effort-follows-the-tasks-complexity-and-only-rises-inside-a-conversation).

## The measurement of an effort for each complexity (2026-12-24)

The maintainer measured, for [#201](https://github.com/Mikode13/harness/issues/201), an effort
policy on the default mix (GPT-6.2 Sol planning, GPT-6 Luna executing, Sonnet reviewing) at
`44e7d46`, three runs of each task without pauses. The results, in `evals/results/`:

- The configured efforts, `high`, `xhigh` and `high`: `2026-12-23T16-39-17-543Z-default-workflow`,
  and `2026-12-24T02-53-25-534Z-default-workflow` for `session` and `strict-lint`.
- `trivial:low,simple:medium,complex:high,very_complex:xhigh` for every role:
  `2026-12-24T03-13-23-168Z-default-workflow`, and `2026-12-23T17-55-28-966Z-default-workflow` for
  `plan`.
- Every role at `high`, on `event-log`: `2026-12-24T11-50-00-242Z-default-workflow`.

The Anthropic account ran out of credit on 2026-12-23, so nothing else of that day's results that
needed the reviewer counts.

Means per run, from the configured efforts to the policy:

| Task          | What changed                    | Cost             | Seconds    | Accepted |
| ------------- | ------------------------------- | ---------------- | ---------- | -------- |
| `session`     | every role to `medium`          | $0.186 to $0.135 | 204 to 141 | 3 to 3   |
| `strict-lint` | every role to `medium`          | $0.112 to $0.088 | 160 to 124 | 3 to 3   |
| `bugfix`      | every role to `medium`          | $0.052 to $0.063 | 45 to 81   | 3 to 3   |
| `big-docs`    | the executor to `high`          | $0.133 to $0.126 | 144 to 114 | 3 to 3   |
| `event-log`   | planner and reviewer to `xhigh` | $0.278 to $0.470 | 597 to 697 | 2 to 3   |

### A lower effort saved on simple tasks, and most of it was the planner's

- **What happened:** at `medium`, `session` and `strict-lint` cost 27 % and 22 % less, past the
  spread, with every run accepted. `bugfix` cost more.
- **Evidence:**
  - The planner's share, its explorers left out, went from $0.115 to $0.076 on `session` and from
    $0.063 to $0.051 on `strict-lint`.
  - In `bugfix`, one run asked the reviewer again after an answer that was not valid JSON, and in
    two the planner wrote 2.4k and 3.3k tokens, against 0.8k in the third.
  - The judges' mean grade on `strict-lint` went from 0.68 to 0.60, inside the spread.

### The executor did as well at `high` as at `xhigh`

- **What happened:** on `big-docs` it took 21 % less time at the same cost and quality. On
  `event-log`, with every role at `high`, a run cost $0.245 against $0.278 and took 467 s against
  597 s, with two runs of three accepted on each side.

### A reviewer at `xhigh` may catch what one at `high` approves

- **What happened:** on `event-log`, with the planner and the reviewer at `xhigh`, no run was
  approved with failing tests, against two of the six with the reviewer at `high`.
- **Evidence:**
  - The reviewer's share went from $0.141 to $0.311 a run, and its rounds from 2.7 to 4.7.
  - Each of the three runs graded as high as the best of the other six, 0.82, or higher.
  - A run cost 80 % more than the mean of those six, and an accepted solution 20 % more.
- **What it does not show:** that it is the reviewer's effort, as the planner's rose too, or that
  it holds beyond nine runs.

### A planner at `xhigh` covered no more

- **What happened:** on `plan`, the median coverage was 1 at both efforts, and the median cost
  $0.075 at `high` and $0.089 at `xhigh`, inside the spread.

### Asking Jev for the complexity moved no route

- **What happened:** `evals:router`, held-out cases included, decided 20 of 21 right with the
  estimate and without it, with the same route in every case
  (`2026-12-23T16-36-38-384Z-router` and `2026-12-23T16-36-43-253Z-router`). The one it missed was
  `hinted-job-readme`, known since 2026-12-13.
- **What it does not show:** whether the estimates are right, as the cases do not say how hard each
  one is. Jev called `large-feature`, a short version of `event-log`, `complex`, where the task is
  labelled `very_complex`.

**What changed:**
[the default mix has an effort for each complexity, and the router estimates it](decisions.md#the-default-mix-has-an-effort-for-each-complexity-and-the-router-estimates-it).
