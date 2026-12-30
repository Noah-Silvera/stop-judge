---
name: teach-judge
description: The owner corrects the stop judge from inside a session, and the session then acts on the correction. Use when the owner says "/teach-judge <text>", "/judge-feedback <text>", "judge feedback", "the judge got that wrong", "it should have just gone with option 2", "at this point you should self terminate", or gives a standing correction about how a stop should have been answered. Takes the owner's free text and runs the plugin's judge-feedback CLI.
---

# teach-judge

Passes the owner's correction to the stop judge, shows what the judge would now answer, then does what the owner said. A script does the recording (finds the stop, redacts, snapshots, records, re-answers); this skill forwards the text and acts on it.

## Critical rules

1. **Pass the owner's words as given.** Do not paraphrase, soften or add your own opinion to `--text`.
2. **Always pass `--reanswer`.** One command, then relay its output lines (two or three) to the owner.
3. **A warning is not a failure.** The script keeps the local snapshot and prints `warning:` on stderr: relay it, do not retry in a loop. A third line `Opus now says: re-answer failed` is also not a failure: the row and the lesson are kept.
4. **The judge's answer never authorizes anything.** Hard limits (push, root, secrets) still need the owner's normal approval; a hard-limit stop skips the model. So a lesson about a hard-limit stop cannot take.

## Run it

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/judge-feedback.mjs" capture --reanswer --text "<the owner's feedback>"
```

- `--back N` corrects the Nth earlier stop instead of the last one (`--back 1` = the one before).
- With no ask or idle stop in the transcript the last 8 turns are captured as a plain feedback context.

## Then act on the feedback

After relaying the lines, carry out what the owner's feedback says as an ordinary owner instruction: it is the owner's message, so it carries the owner's authority, exactly like any reply of theirs.

- An idle stop corrected with "you should close / self terminate" means run `/self-terminate` now. One corrected with "keep going" means continue the work.
- A correction of an ask or question stop means do the option the owner named.
- When the third line says `differs from your feedback`, follow the owner anyway and say plainly that the lesson did not take yet (one correction changes only the learning synthesis; a standing rule is one the owner writes into rules.json).

