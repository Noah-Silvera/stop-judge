# stop-judge

A second model answers a coding agent's end-of-turn questions the way you would, and is graded against what you actually answered. It runs in **shadow mode**: it records its answer and never touches the session.

## What you need

- Node 20+.
- The `turn-ending-check` plugin from the rule-enforcement toolkit, with `TURN_CHECK_STOP_JUDGE=1` set. Its Stop hook queues each `## ▶ Your call` stop under `~/.claude/state/stop-judge/pending/`. This plugin has no hook of its own.
- A model: `ANTHROPIC_API_KEY` (the Anthropic Messages API, the default), or `STOP_JUDGE_LLM_URL` (any OpenAI-compatible chat completions URL) with `STOP_JUDGE_LLM_KEY`.

Each judged stop sends the question, the recent conversation and your guidance files to that model.

## Run it

```bash
node bin/stop-judge.mjs              # one pass
node bin/stop-judge.mjs --watch 60   # keep going
```

The judge is given your standing guidance from `~/.claude/CLAUDE.md`, or the colon-separated files in `STOP_JUDGE_GUIDANCE`.

## Hard limits

Some asks are never answered, whatever the model says: pushes, force operations, root actions, secrets, issuing credentials, outward-facing actions and the like. They are screened before the model is called.

## Approved patterns

A pattern is a standing answer you have approved. Write them in `~/.claude/state/stop-judge/rules.json`:

```json
[{ "id": 1, "status": "active", "rule": "When a choice is offered with one option marked recommended, take it.", "scope_sources": ["interactive-ask"] }]
```

Only `active` patterns reach the prompt. A row records which pattern its answer cites, so you can see how many stops your patterns already cover. Nothing writes patterns for you.

## Shadow mode and live mode

`STOP_JUDGE_MODE` is `shadow` (default) or `off`. The code has a `live` path that would deliver an answer into a waiting session, but delivery needs an adapter for your host, and **none is shipped**: `live` behaves as `shadow` here.

To act on an answer today, have the agent ask first:

```bash
ONESHOT_JUDGE=live node bin/ask-judge.mjs --question "Option A or B?" --options '["A","B"]'
```

Exit 0 means proceed with the printed choice, 5 means ask the human, 6 is an error (ask the human). At most 3 proceeds per `CLAUDE_SESSION_NAME`.

## Grading

On a later pass, the judge's answer is compared with your first reply after the question: `agree`, `partial`, `disagree` or `not-comparable`. No reply within 24 hours is `unanswered`.

```bash
node bin/stop-judge-report.mjs --post        # this week's numbers, kept for week-over-week comparison
node bin/stop-judge-replay.mjs --since <date>       # judge past stops from the turn-ending log
node bin/stop-judge-replay.mjs --gold        # re-check every stop you have corrected
```

When the judge gets one wrong, say so in the session: the `teach-judge` skill records your correction, keeps the stop as a regression case and shows what the judge would answer now.

## Where decisions go

`~/.claude/state/stop-judge/decisions.jsonl` (override with `STOP_JUDGE_SINK_PATH`). To review judged stops in another tool, set `STOP_JUDGE_SUGGESTIONS_MODULE` to a module exporting `submit({ module: 'slice-decisions', row })`; `bin/stop-judge.mjs` calls it for every row it records, after writing the local file. The report and replay read the local file, so corrections made in the other tool have to be appended there.

## Install

```
/plugin marketplace add Noah-Silvera/stop-judge
/plugin install stop-judge@stop-judge
```

MIT licensed.
