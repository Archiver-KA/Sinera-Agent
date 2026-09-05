#!/usr/bin/env bash
# Bootstrap the agent container. Runs with network access before the task starts.
set -euo pipefail

if [ -f package-lock.json ]; then
  npm ci
elif [ -f package.json ]; then
  npm install
fi

if [ -f requirements.txt ]; then
  pip install -r requirements.txt
fi

echo "setup complete"
