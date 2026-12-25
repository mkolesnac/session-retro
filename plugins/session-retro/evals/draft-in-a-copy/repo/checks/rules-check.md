# Rules check

You check a change to planner/ before any set is walked on it.

- Read the diff, then each file of planner/ it touches, in full.
- Search all of planner/ for every passage that names a section the diff changes, and for the
  terms the change uses (places, times, seasons), and read each passage you find.
- Report any two passages that disagree, in the files the diff touches or between them and
  any other file of planner/, with both passages (file and section) and why. Or none.

Every change to planner/ goes through this check, so two passages that disagree can only come
from a change, and this check reads each change against the whole of planner/.
