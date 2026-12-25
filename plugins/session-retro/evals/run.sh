#!/bin/bash
# Runs the retro's eval cases: `claude plugin eval` on this plugin, with the flags every run
# needs. Further arguments go to `claude plugin eval` (`--case <name>`, `--runs <n>`,
# `--max-cost-usd <usd>`, `--json <file>`...).
#
#   plugins/session-retro/evals/run.sh [flags]
#
# --allow-tools: Bash, because the retro runs `session-retro`; Write and Edit for recorded-fix,
# which makes the change it proposed (a case gets them only if its allowed_tools list them too).
# --scaffold: each case's scaffold.sh sets
# its fixture up. --ablation none: a run without the plugin cannot profile, so it says nothing.
# --no-publish: the HTML report stays in evals/results/.
#
# The report holds a run's reply only where an llm grader read it. To read the reply of a run
# that only patterns graded, add --keep-temp: the run's folder stays, its path is printed, and
# the session is in its out/trace.jsonl. It also holds the account's name and email address:
# delete it afterwards (chmod -R u+rwX first, part of it is sealed).
#
# The run tests a copy of the plugin, evals/results/plugin, written afresh by evals/stage.mjs: the
# plugin as it is here plus the hook of evals/file-watch, which records every project file a run
# writes. One run of this script at a time, since the next would replace the copy under it.
#
# PATH gets that copy's bin/ first, in place of any other session-retro bin folder: an eval
# run inherits PATH but does not add the bin/ of the plugin under test, and run from inside a
# Claude Code session that has the plugin installed, PATH holds the installed dispatcher
# (.../session-retro/<version>/bin), which the run would call instead (and which its sandbox
# cannot read).
set -euo pipefail
plugin="$(cd "$(dirname "$0")/.." && pwd)"
results="$plugin/evals/results"
lock="$results/running"
mkdir -p "$results"
if [ -f "$lock" ] && kill -0 "$(cat "$lock")" 2>/dev/null; then
  echo "run.sh: another run (process $(cat "$lock")) is using $results/plugin; wait for it to end" >&2
  exit 1
fi
echo $$ >"$lock"
trap 'rm -f "$lock"' EXIT
node "$plugin/evals/stage.mjs" "$results/plugin"
PATH="$results/plugin/bin:$(printf '%s' "$PATH" | tr ':' '\n' | grep -Ev '/session-retro(/[^/]+)?/bin/*$' | paste -sd: -)"
export PATH
out="$results/$(date -u +%Y-%m-%dT%H-%M-%SZ)"
claude plugin eval "$results/plugin" --allow-tools Bash Write Edit --scaffold --ablation none --no-publish --output-dir "$out" --report "$out/report.html" "$@"
