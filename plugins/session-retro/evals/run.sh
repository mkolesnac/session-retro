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
# PATH gets this plugin's bin/ first, in place of any other session-retro bin folder: an eval
# run inherits PATH but does not add the bin/ of the plugin under test, and run from inside a
# Claude Code session that has the plugin installed, PATH holds the installed dispatcher, which
# the run would call instead (and which its sandbox cannot read).
set -euo pipefail
plugin="$(cd "$(dirname "$0")/.." && pwd)"
PATH="$plugin/bin:$(printf '%s' "$PATH" | tr ':' '\n' | grep -v '/session-retro/bin/*$' | paste -sd: -)"
export PATH
exec claude plugin eval "$plugin" --allow-tools Bash Write Edit --scaffold --ablation none --no-publish "$@"
