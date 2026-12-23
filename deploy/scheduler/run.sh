#!/bin/sh
# Game scheduler: calls server jobs on a timetable using the runtime http_key.
# Battles are also closed lazily when their player comes back; the 5-minute sweep
# unfreezes Decks for players who don't.
# The monthly top-up is idempotent per calendar month (America/Chicago), so it is
# called daily: the first call of each month does the work, later calls are no-ops.
set -eu
: "${NAKAMA_URL:?}" "${NAKAMA_HTTP_KEY:?}"

cat > /etc/crontabs/root <<CRON
# 06:15 UTC is just after midnight in Baton Rouge.
15 6 * * * /scheduler/call.sh admin_topup
# Close battles left idle (cards already spent stay spent).
*/5 * * * * /scheduler/call.sh admin_battle_expire
# Announce, arm and score the finale. Does nothing until one is scheduled.
* * * * * /scheduler/call.sh admin_finale_tick
CRON

# Run once at start so a missed month is caught up after downtime.
/scheduler/call.sh admin_topup || true
exec crond -f -l 6
