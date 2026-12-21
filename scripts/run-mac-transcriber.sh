#!/usr/bin/env bash
set -euo pipefail

# PEGAccess Mac Transcriber -> Cloudflare R2
# ------------------------------------------
# Runs locally on Apple Silicon (mlx-whisper) or via Groq Whisper API (~15s/meeting),
# generates full transcripts + WebVTT captions + rich chapters, and uploads directly
# to Cloudflare R2 via https://pegaccess.com/api/transcripts/upload (0 GitHub minutes).
#
# One-time setup on your Mac:
#   brew install ffmpeg
#   # Option A (fastest, $0 free tier / $0.04/hr): export GROQ_API_KEY="gsk_..."
#   # Option B (100% local Apple Silicon GPU, $0):  pip3 install mlx-whisper
#   export TRANSCRIPT_INGEST_TOKEN="<same secret you set in Cloudflare Dashboard>"
#
# Examples:
#   ./scripts/run-mac-transcriber.sh --station wakefield-nh-clearview --max-videos 5
#   ./scripts/run-mac-transcriber.sh --max-videos 3

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "Error: ffmpeg is required. Install with: brew install ffmpeg" >&2
  exit 1
fi

if [[ -z "${TRANSCRIPT_INGEST_TOKEN:-}" ]]; then
  echo "Warning: TRANSCRIPT_INGEST_TOKEN is not set. Set it to upload transcripts to Cloudflare R2." >&2
fi

exec python3 "$SCRIPT_DIR/generate-chapters.py" --no-local-chapters "$@"
