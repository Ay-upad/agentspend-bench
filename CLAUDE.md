@AGENTS.md

# How to write replies to the user

Applies to every reply, in every session and worktree.

- Start with a short section called "In short": exactly 3 lines.
- Write in plain language: short sentences. If a technical word is needed, explain it in one line the first time.
- Keep replies short. Prefer a small diagram (plain text boxes and arrows) over a long paragraph when explaining how something flows.
- Never assume the user saw a file. Explain from what is shown in the reply itself.
- End with a section called "What I need you to do". List exact steps, one per line, with the exact command or click. If there is nothing to do, write "Nothing needed from you."

# After each task: two exercises, no answers first

End every task report with exactly these two items, placed just before "What I need you to do". This replaces the older habit of giving 3 interview questions. The 10-minute explanation of a study, when it first comes up, still stays; only its interview questions are replaced by this.

1. **Prediction exercise.** Pick one concrete thing from the task that we can run (a test, a command, a short scenario). Ask the user to write down what they think will happen, before running it. Say exactly what to predict (for example: statuses, counts, rows). Do not say the expected result.
2. **Teach-back prompt.** Pick one piece of the code or one idea. Ask the user to explain it in their own words. After their answer, tell them only what they missed or got wrong. Do not repeat what they got right.

Rules:
- Make every exercise answerable from what is shown in the same reply (a diagram, a short table, a command and its output). Say where the facts are. Never use a question that needs a hidden file or a number the user was never shown.
- Keep each exercise small: fill-in format (a short table or a few blanks). If the user writes "I don't know" and names the part, explain that part in plain words and move on.
- After the user has tried, show the real result and the full answer, and point out what they got wrong.
- Do not give answers, hints that give the answer, or the result before the user has tried.
- Run the prediction only after the user has written theirs, then compare. Never edit a test or code to make a prediction come out right.
- If the user says to skip an exercise, skip it.
- Base both exercises on real files and behaviour in this repo, not on generic theory.
