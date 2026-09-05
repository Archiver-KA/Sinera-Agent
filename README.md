# Sinera-Agent

Agent workspace for the Sinera platform.

This repository is wired for remote coding agents (OpenAI Codex via the ChatGPT
app, including mobile). Agents clone `main`, work on a branch, and open a pull
request — nothing is pushed to `main` directly.

## Layout

| Path | Purpose |
| --- | --- |
| `AGENTS.md` | Instructions read by Codex before it touches the code |
| `scripts/setup.sh` | Environment bootstrap run by the agent container |
| `src/` | Application source |
| `docs/` | Specs and design notes |

## Working with the agent from mobile

1. Open the ChatGPT app → **Codex**.
2. Pick the `Archiver-KA/Sinera-Agent` repository.
3. Describe the task and send it.
4. When the run finishes, tap **Create PR**.
