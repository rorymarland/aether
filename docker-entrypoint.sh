#!/bin/sh
# Make sure the data directory is writable, then drop root and run Aether as PUID:PGID.
# NAS bind mounts are usually created by Docker as root, which the unprivileged app user
# can't write to. PUID/PGID let you match the owner of your share (default 1000:1000).
set -e
PUID="${PUID:-1000}"
PGID="${PGID:-1000}"
DATA="${AETHER_DATA_DIR:-/data}"

if [ "$(id -u)" = "0" ]; then
	mkdir -p "$DATA"
	# Only chown when needed, so large data dirs don't get walked on every start.
	if [ "$(stat -c '%u:%g' "$DATA")" != "$PUID:$PGID" ] || find "$DATA" -mindepth 1 \( ! -user "$PUID" -o ! -group "$PGID" \) -print -quit | grep -q .; then
		echo "aether: setting ownership of $DATA to $PUID:$PGID"
		chown -R "$PUID:$PGID" "$DATA"
	fi
	exec setpriv --reuid="$PUID" --regid="$PGID" --clear-groups "$@"
fi

exec "$@"
