#!/usr/bin/env bash
#
# Builds the Lambda deployment zip via Dockerfile.lambda.
#
# One zip serves both functions — they differ only by handler:
#   API    → dist/lambda.handler
#   Worker → dist/sqs-handler.handler
#
# Usage:
#   ./scripts/build-lambda.sh
#   ARCH=x86_64 ./scripts/build-lambda.sh
set -euo pipefail

cd "$(dirname "$0")/.."

ARCH="${ARCH:-arm64}"
OUT_DIR="${OUT_DIR:-dist-lambda}"
NODE_VERSION="${NODE_VERSION:-22}"
ZIP="${OUT_DIR}/postos-lambda.zip"

# Docker's platform names differ from Lambda's: Lambda says arm64/x86_64.
case "${ARCH}" in
  arm64)  DOCKER_PLATFORM="linux/arm64" ;;
  x86_64) DOCKER_PLATFORM="linux/amd64" ;;
  *) echo "ARCH must be arm64 or x86_64 (got '${ARCH}')" >&2; exit 2 ;;
esac

echo "Building Lambda package for ${ARCH} on Node ${NODE_VERSION}..."

docker build \
  --platform "${DOCKER_PLATFORM}" \
  --build-arg "NODE_VERSION=${NODE_VERSION}" \
  --file Dockerfile.lambda \
  --target artifact \
  --output "type=local,dest=${OUT_DIR}" \
  .

if [[ ! -f "${ZIP}" ]]; then
  echo "Build produced no zip at ${ZIP}" >&2
  exit 1
fi

zipped_bytes=$(wc -c < "${ZIP}" | tr -d ' ')
unzipped_bytes=$(unzip -l "${ZIP}" | tail -1 | awk '{print $1}')

to_mb() { awk -v b="$1" 'BEGIN { printf "%.1f", b / 1048576 }'; }

echo
echo "  ${ZIP}"
echo "  zipped:   $(to_mb "${zipped_bytes}") MB"
echo "  unpacked: $(to_mb "${unzipped_bytes}") MB"
echo

# Lambda's hard ceiling is 250 MB unpacked. Direct upload is capped at 50 MB
# zipped; above that the zip must be staged in S3 first, which still counts
# against the same 250 MB.
if (( unzipped_bytes > 262144000 )); then
  echo "ERROR: over Lambda's 250 MB unpacked limit. Drop unused AWS SDK clients" >&2
  echo "       or move to a container image deployment." >&2
  exit 1
fi
if (( unzipped_bytes > 209715200 )); then
  echo "WARNING: within 20% of the 250 MB unpacked limit."
fi
if (( zipped_bytes > 52428800 )); then
  echo "NOTE: over 50 MB zipped — upload via S3 (aws s3 cp, then --code S3Bucket=...),"
  echo "      not 'aws lambda update-function-code --zip-file'."
fi

cat <<'EOF'
Deploy checklist for both functions:

  Runtime      nodejs22.x
  Architecture matches the ARCH this was built with
  Handler      API    dist/lambda.handler
               Worker dist/sqs-handler.handler

  Environment  FONTCONFIG_PATH=/var/task/fonts   <- text renders as boxes without it
               NODE_ENV=production
               QUEUE_DRIVER=sqs
               STORAGE_DRIVER=r2
               RATE_LIMIT_DRIVER=dynamodb
               DATABASE_POOL_MAX=2               <- per container, not per account

  Worker only  ReportBatchItemFailures on the event source mapping,
               and maxReceiveCount == DEFAULT_MAX_ATTEMPTS (3).

  No VPC       Keeping both functions out of a VPC is what avoids a NAT Gateway.
EOF
