#!/usr/bin/env bash
# MongoDB backup with retention: one gzip archive per run (mongodump --archive --gzip), old archives pruned.
#
#   MONGO_URI="mongodb+srv://backup-user:***@cluster.example.mongodb.net/dexter_erp" ./scripts/backup-mongo.sh
#
# Env / flags:
#   MONGO_URI              connection string (required; use a read-only backup user). Falls back to .env in the cwd.
#   BACKUP_DIR   (-d)      target folder                (default ./backups)
#   RETENTION_DAYS (-r)    delete archives older than N days (default 14)
#   BACKUP_S3_URI (-s)     optional "s3://bucket/prefix" — copies each archive with the AWS CLI (SSE on the bucket)
# Cron (02:15 daily):  15 2 * * * cd /opt/dexter/backend && MONGO_URI=... ./scripts/backup-mongo.sh >> /var/log/dexter-backup.log 2>&1
# Requires MongoDB Database Tools (mongodump) on PATH.
set -euo pipefail

BACKUP_DIR="${BACKUP_DIR:-./backups}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"
BACKUP_S3_URI="${BACKUP_S3_URI:-}"
while getopts "d:r:s:" opt; do
  case "$opt" in
    d) BACKUP_DIR="$OPTARG" ;;
    r) RETENTION_DAYS="$OPTARG" ;;
    s) BACKUP_S3_URI="$OPTARG" ;;
    *) echo "usage: $0 [-d dir] [-r retentionDays] [-s s3://bucket/prefix]" >&2; exit 2 ;;
  esac
done

if [[ -z "${MONGO_URI:-}" && -f .env ]]; then
  MONGO_URI="$(grep -E '^MONGO_URI=' .env | head -n1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//')"
fi
: "${MONGO_URI:?MONGO_URI is required}"
[[ "$RETENTION_DAYS" =~ ^[0-9]+$ ]] || { echo "RETENTION_DAYS must be a whole number" >&2; exit 2; }
command -v mongodump >/dev/null || { echo "mongodump not found (install MongoDB Database Tools)" >&2; exit 1; }

mkdir -p "$BACKUP_DIR"
umask 077 # archives hold personal / financial data
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
file="$BACKUP_DIR/dexter-erp-$stamp.archive.gz"

echo "[$(date -u +%FT%TZ)] backup → $file"
mongodump --uri="$MONGO_URI" --archive="$file" --gzip --quiet
size="$(du -h "$file" | cut -f1)"
sha="$(sha256sum "$file" | cut -d' ' -f1)"
echo "$sha  $(basename "$file")" > "$file.sha256"
echo "[$(date -u +%FT%TZ)] done ($size, sha256 $sha)"

if [[ -n "$BACKUP_S3_URI" ]]; then
  command -v aws >/dev/null || { echo "aws CLI not found — skipping S3 copy" >&2; exit 1; }
  aws s3 cp "$file" "${BACKUP_S3_URI%/}/$(basename "$file")" --only-show-errors
  aws s3 cp "$file.sha256" "${BACKUP_S3_URI%/}/$(basename "$file").sha256" --only-show-errors
  echo "[$(date -u +%FT%TZ)] copied to $BACKUP_S3_URI"
fi

# retention (local copies only; use an S3 lifecycle rule for the bucket)
pruned=0
while IFS= read -r -d '' old; do
  rm -f -- "$old" "$old.sha256"
  pruned=$((pruned + 1))
done < <(find "$BACKUP_DIR" -maxdepth 1 -type f -name 'dexter-erp-*.archive.gz' -mtime +"$RETENTION_DAYS" -print0)
echo "[$(date -u +%FT%TZ)] retention ${RETENTION_DAYS}d: pruned $pruned archive(s)"
