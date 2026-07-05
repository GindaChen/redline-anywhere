#!/usr/bin/env bash
# L002 — MV3 extension world: multi-file inject, shadow overlay, storage.
# idempotent; assembles throwaway builds under artifacts/build and writes
# artifacts/run.log. requires node >= 21 and Google Chrome.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p artifacts
node run.mjs 2>&1 | tee artifacts/run.log
