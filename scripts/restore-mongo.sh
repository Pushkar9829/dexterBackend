#!/usr/bin/env bash
# Restore a backup made by backup-mongo.sh. DESTRUCTIVE with --drop: collections in the target are replaced.
#
#   MONGO_URI="mongodb://127.0.0.1:27017/dexter_erp?replicaSet=rs0" ./scripts/restore-mongo.sh backups/dexter-erp-20261126T021500Z.archive.gz
#
# Flags:
#   --drop            drop each collection before restoring it (full point-in-time restore)
#   --yes             skip the interactive confirmation (automation)
#   --from-db NAME    database name inside the archive (default dexter_erp)
#   --to-db NAME      restore into a different database (e.g. dexter_erp_restore_test for a restore drill)
set -euo pipefail

archive=""
drop=""
yes=""
from_db="dexter_erp"
to_db=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --drop) drop="--drop" ;;
    --yes) yes=1 ;;
    --from-db) from_db="$2"; shift ;;
    --to-db) to_db="$2"; shift ;;
    -*) echo "unknown flag $1" >&2; exit 2 ;;
    *) archive="$1" ;;
  esac
  shift
done
[[ -n "$archive" && -f "$archive" ]] || { echo "usage: $0 <archive.gz> [--drop] [--yes] [--from-db dexter_erp] [--to-db name]" >&2; exit 2; }
: "${MONGO_URI:?MONGO_URI is required}"
command -v mongorestore >/dev/null || { echo "mongorestore not found (install MongoDB Database Tools)" >&2; exit 1; }

if [[ -f "$archive.sha256" ]]; then
  (cd "$(dirname "$archive")" && sha256sum -c "$(basename "$archive").sha256" --quiet) || { echo "checksum mismatch — refusing to restore" >&2; exit 1; }
  echo "checksum OK"
fi

target_host="$(printf '%s' "$MONGO_URI" | sed -E 's#^[a-z+]+://([^@/]*@)?([^/?]+).*#\2#')"
echo "Restore $archive → host $target_host, db ${to_db:-$from_db} ${drop:+(DROP existing collections)}"
if [[ -z "$yes" ]]; then
  read -r -p "Type RESTORE to continue: " answer
  [[ "$answer" == "RESTORE" ]] || { echo "aborted"; exit 1; }
fi

ns_args=()
if [[ -n "$to_db" ]]; then ns_args=(--nsFrom="$from_db.*" --nsTo="$to_db.*"); fi
mongorestore --uri="$MONGO_URI" --archive="$archive" --gzip $drop ${ns_args[@]+"${ns_args[@]}"}
echo "restore finished"
