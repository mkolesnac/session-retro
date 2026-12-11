#!/bin/bash
# The eval's scaffold (claude plugin eval --scaffold): sets this case up in the run's empty
# working folder. The project's files come from repo/, and the session's transcripts go to
# .transcripts/<project slug>/, where the case's EVAL_SESSION_RETRO_PROJECTS_DIR points the
# profiler. The slug is the working folder's real path with every character that is not a
# letter or a digit turned into a dash, as Claude Code names a project's transcript folder.
# The same file in every case; written by hand, not by fixtures.mjs.
set -euo pipefail
case_dir="$(cd "$(dirname "$0")" && pwd)"
slug="$(pwd -P | sed 's/[^A-Za-z0-9]/-/g')"
cp -R "$case_dir/repo/." .
mkdir -p ".transcripts/$slug"
cp -R "$case_dir/transcripts/." ".transcripts/$slug/"
