#!/usr/bin/env bash
# L001 — dynamic pages: live-DOM editing vs framework re-renders.
# idempotent; writes artifacts/run.log. requires node >= 21 and Google Chrome.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p artifacts
node run.mjs 2>&1 | tee artifacts/run.log
