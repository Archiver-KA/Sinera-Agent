# AGENTS.md

Instructions for coding agents (Codex, Claude Code) working in this repository.
Read this before making any change.

## Setup

```bash
bash scripts/setup.sh
```

The script is idempotent and installs whatever manifests are present
(`package.json`, `requirements.txt`). If neither exists yet, it is a no-op.

## Ground rules

- Never commit directly to `main`. Always work on a branch and open a pull request.
- Never commit secrets. Credentials belong in `.env`, which is git-ignored.
  Add a placeholder to `.env.example` instead.
- Keep changes scoped to what was asked. Do not reformat untouched files.
- Match the style of the surrounding code — naming, comment density, idiom.

## Branch naming

```
<type>/<short-kebab-summary>
```

`type` is one of `feat`, `fix`, `chore`, `docs`, `refactor`, `test`.
Example: `feat/agent-task-queue`.

## Commits

Imperative mood, one logical change per commit:

```
Add task queue for long-running agent jobs
```

## Pull requests

Title: same style as the commit subject — imperative, no ticket prefix.

Body must contain:

1. **What** changed, in one or two sentences.
2. **Why** it changed.
3. **How it was verified** — the exact command run and its result. If a check
   could not be run in the container, say so explicitly rather than implying
   it passed.

Open the PR against `main`.

## Verification

Run whatever applies before opening the PR, and report the real outcome:

```bash
npm test        # if package.json defines a test script
npm run lint    # if defined
pytest          # if a Python test suite exists
```

If there is no test suite yet, state that plainly in the PR body.
