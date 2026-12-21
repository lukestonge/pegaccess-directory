#!/usr/bin/env python3
"""
PEGAccess Universal Auto-Chapter Generator
------------------------------------------
Automatically discovers recent municipal meeting videos from stations.json
(Castus, Cablecast, GenericJSON), extracts audio via ffmpeg, transcribes with
open-source faster-whisper (tiny.en), detects municipal agenda transitions
(Call to Order, Pledge of Allegiance, Public Comment, Public Hearing, Old/New
Business, Non-Public Session, Adjournment, etc.), and writes hosted chapter
indexes to chapters/<station-id>.json.

Never overwrites video IDs that already exist in chapters/<station-id>.json
so manual edits made in PEGAccess Studio are always preserved.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any


ROOT = Path(__file__).resolve().parent.parent
STATIONS_PATH = ROOT / "stations.json"
CHAPTERS_DIR = ROOT / "chapters"

# Curated municipal meeting chapter detectors: (Chapter Label, regex pattern, min_gap_seconds)
CHAPTER_RULES: list[tuple[str, re.Pattern[str], int]] = [
    ("Call to Order", re.compile(r"\b(call\s+(this\s+|the\s+)?meeting\s+to\s+order|come\s+to\s+order|meeting\s+is\s+called\s+to\s+order|welcome\s+to\s+(the\s+)?(tonight'?s\s+)?(planning|zoning|select|school|budget|conservation)\s+(board|committee|commission))\b", re.I), 900),
    ("Pledge of Allegiance", re.compile(r"\b(pledge\s+of\s+allegiance|i\s+pledge\s+allegiance)\b", re.I), 900),
    ("Roll Call", re.compile(r"\b(roll\s+call|take\s+(the\s+)?roll|attendance\s+roll|seat(ing)?\s+(the\s+)?alternates?)\b", re.I), 900),
    ("Approval of Agenda", re.compile(r"\b(approv(e|al\s+of)\s+(the\s+|tonight'?s\s+)?agenda|adopt\s+(the\s+)?agenda|changes?\s+to\s+(the\s+)?agenda)\b", re.I), 600),
    ("Consent Agenda", re.compile(r"\b(consent\s+agenda|consent\s+calendar)\b", re.I), 600),
    ("Approval of Minutes", re.compile(r"\b(approval\s+of\s+(the\s+)?minutes|approve\s+(the\s+)?minutes|review\s+(of\s+)?(the\s+)?minutes|motion\s+to\s+approve\s+(the\s+)?(meeting\s+)?minutes)\b", re.I), 480),
    ("Public Comment", re.compile(r"\b(open\s+(up\s+)?(the\s+)?(floor\s+for\s+|to\s+)?public\s+(comment|input)|time\s+for\s+public\s+(comment|input)|public\s+comment\s+(period|session|is\s+now\s+open)|citizen\s+comment|audience\s+of\s+citizens|anyone\s+from\s+the\s+public\s+(wish|like)\s+to\s+speak)\b", re.I), 600),
    ("Public Hearing", re.compile(r"\b(open\s+(the\s+)?public\s+hearing|public\s+hearing\s+(on|for|is\s+now\s+open)|continu(ed|ing)\s+public\s+hearing)\b", re.I), 300),
    ("Site Plan Review", re.compile(r"\b(site\s+plan\s+(review|application|approval)|minor\s+site\s+plan|major\s+site\s+plan)\b", re.I), 480),
    ("Subdivision & Lot Line", re.compile(r"\b(subdivision\s+(application|review|plan|hearing)|boundary\s+line\s+adjustment|lot\s+line\s+adjustment|lot\s+merger)\b", re.I), 480),
    ("Conditional Use Permit", re.compile(r"\b(conditional\s+use\s+permit|special\s+use\s+permit)\b", re.I), 480),
    ("Variance & Special Exception", re.compile(r"\b(application\s+for\s+(a\s+)?variance|variance\s+(request|application|hearing)|special\s+exception|equitable\s+waiver|administrative\s+appeal)\b", re.I), 480),
    ("Zoning & Ordinances", re.compile(r"\b(zoning\s+(amendments?|ordinances?|changes?|articles?)|ordinance\s+(amendment|review|revision)|land\s+use\s+regulations?)\b", re.I), 480),
    ("Master Plan & CIP", re.compile(r"\b(master\s+plan|capital\s+improvements?\s+(plan|program|committee)|cip\s+(update|review|report))\b", re.I), 480),
    ("Appointments", re.compile(r"\b(appointments?\s+and\s+resignations?|scheduled\s+appointments?|first\s+appointment|reappointment)\b", re.I), 480),
    ("Correspondence", re.compile(r"\b(correspondence|communications\s+and\s+correspondence|mail\s+and\s+correspondence)\b", re.I), 480),
    ("Old Business", re.compile(r"\b(old\s+business|unfinished\s+business|continued\s+business)\b", re.I), 480),
    ("New Business", re.compile(r"\b(new\s+business|next\s+item\s+(under|on)\s+new\s+business|other\s+business)\b", re.I), 480),
    ("Budget & Finance", re.compile(r"\b(budget\s+(review|update|hearing|discussion|presentation)|financial\s+report|treasurer'?s?\s+report|operating\s+budget|tax\s+rate)\b", re.I), 480),
    ("Warrant Articles", re.compile(r"\b(warrant\s+articles?|petitioned\s+warrant|town\s+meeting\s+warrant)\b", re.I), 480),
    ("Roads & Public Works", re.compile(r"\b(public\s+works\s+(report|update|director)|highway\s+(department|report|garage)|road\s+(paving|maintenance|project|bond)|transfer\s+station)\b", re.I), 480),
    ("Police, Fire & Safety", re.compile(r"\b(police\s+(chief|department)\s+(report|update)|fire\s+(chief|department)\s+(report|update)|emergency\s+management)\b", re.I), 480),
    ("Conservation & Wetlands", re.compile(r"\b(wetlands?\s+(permit|application|buffer)|shoreland\s+(permit|protection)|dredge\s+and\s+fill|conservation\s+(easement|land))\b", re.I), 480),
    ("School & Curriculum", re.compile(r"\b(superintendent'?s?\s+report|principal'?s?\s+report|curriculum\s+(update|report)|student\s+(enrollment|representative)|facilities\s+report)\b", re.I), 480),
    ("Administrator Report", re.compile(r"\b(town\s+administrator'?s?\s+report|town\s+manager'?s?\s+report|city\s+manager'?s?\s+report|land\s+use\s+clerk'?s?\s+report|planner'?s?\s+report)\b", re.I), 480),
    ("Committee Reports", re.compile(r"\b(committee\s+reports?|department\s+reports?|board\s+reports?|selectmen'?s?\s+reports?|member\s+updates?|board\s+updates?)\b", re.I), 480),
    ("Non-Public Session", re.compile(r"\b(non[\s-]?public\s+session|executive\s+session|enter\s+into\s+non[\s-]?public|rsa\s+91[\s-]?a)\b", re.I), 480),
    ("Adjournment", re.compile(r"\b(motion\s+to\s+adjourn|meeting\s+(is\s+)?adjourned|we\s+are\s+adjourned|stand\s+adjourned)\b", re.I), 480),
]

PUBLIC_HEARING_TOPIC_RE = re.compile(
    r"\bpublic\s+hearing\s+(?:on|for)\s+(?:the\s+)?([A-Za-z0-9][A-Za-z0-9\s\-&'/]{3,48})",
    re.I,
)


def http_get_json(url: str, headers: dict[str, str] | None = None, timeout: int = 20) -> Any:
    req_headers = {"User-Agent": "PEGAccess-ChapterBot/1.0"}
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, headers=req_headers)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", errors="replace"))


def fetch_station_videos(station: dict[str, Any]) -> list[dict[str, Any]]:
    """Returns a list of {id, title, stream_url, headers} for supported providers."""
    vp = station.get("vodProvider") or {}
    vtype = (vp.get("type") or "").lower()
    headers = vp.get("requestHeaders") or {}
    videos: list[dict[str, Any]] = []

    if vtype == "castus":
        recent_url = vp.get("recentFeedURL")
        hls_base = (vp.get("hlsBaseURL") or "https://dlttx48mxf9m3.cloudfront.net/outputs").rstrip("/")
        if not recent_url:
            return []
        try:
            payload = http_get_json(recent_url, headers=headers)
        except Exception as exc:
            print(f"  [warn] Castus feed failed for {station['id']}: {exc}")
            return []
        items = payload if isinstance(payload, list) else payload.get("videos") or payload.get("items") or []
        for item in items:
            vid = str(item.get("_id") or "").strip()
            if not vid:
                continue
            meta = item.get("metadata") or {}
            raw_title = str(meta.get("filename") or item.get("title") or vid).strip()
            title = re.sub(r"\.(mp4|mov|m4v|mkv|ts)$", "", raw_title, flags=re.I)
            videos.append({
                "id": vid,
                "title": title,
                "stream_url": f"{hls_base}/{vid}/Default/HLS/out.m3u8",
                "headers": headers,
            })

    elif vtype == "cablecast":
        recent_url = vp.get("recentFeedURL")
        if not recent_url:
            return []
        try:
            payload = http_get_json(recent_url, headers=headers)
        except Exception as exc:
            print(f"  [warn] Cablecast feed failed for {station['id']}: {exc}")
            return []
        vod_by_id = {v.get("id"): v for v in (payload.get("vods") or []) if v.get("id") is not None}
        for show in payload.get("shows") or []:
            show_id = show.get("id")
            title = str(show.get("cgTitle") or show.get("title") or "").strip()
            if not show_id or not title:
                continue
            linked = next((vod_by_id.get(vid) for vid in (show.get("vods") or []) if vod_by_id.get(vid)), None)
            stream_url = linked.get("url") if linked else None
            if not stream_url:
                continue
            videos.append({
                "id": f"cablecast-{show_id}",
                "title": title,
                "stream_url": stream_url,
                "headers": headers,
            })

    elif vtype == "genericjson":
        recent_url = vp.get("recentFeedURL")
        if not recent_url:
            return []
        try:
            payload = http_get_json(recent_url, headers=headers)
        except Exception as exc:
            print(f"  [warn] GenericJSON feed failed for {station['id']}: {exc}")
            return []
        items = payload if isinstance(payload, list) else payload.get("videos") or payload.get("items") or []
        for item in items:
            vid = str(item.get("id") or "").strip()
            stream_url = item.get("hlsStreamURL") or item.get("streamURL")
            if not vid or not stream_url:
                continue
            videos.append({
                "id": vid,
                "title": str(item.get("title") or vid).strip(),
                "stream_url": stream_url,
                "headers": headers,
            })

    return videos


def extract_audio(stream_url: str, headers: dict[str, str], out_wav: Path, max_seconds: int = 12600) -> bool:
    cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error"]
    if headers:
        header_lines = "".join(f"{k}: {v}\r\n" for k, v in headers.items())
        cmd += ["-headers", header_lines]
    cmd += [
        "-i", stream_url,
        "-t", str(max_seconds),
        "-vn",
        "-ac", "1",
        "-ar", "16000",
        "-c:a", "pcm_s16le",
        str(out_wav),
    ]
    try:
        res = subprocess.run(cmd, timeout=300, check=False)
        return res.returncode == 0 and out_wav.exists() and out_wav.stat().st_size > 16000
    except Exception as exc:
        print(f"  [warn] ffmpeg failed: {exc}")
        return False


def _clean_topic_phrase(raw: str) -> str:
    # Stop at sentence punctuation or filler conjunctions
    trimmed = re.split(r"[.,;?!]|\b(?:and\s+we|so\s+we|at\s+this\s+time|is\s+now|please)\b", raw, maxsplit=1, flags=re.I)[0]
    words = [w for w in trimmed.strip().split() if w]
    if len(words) < 2:
        return ""
    phrase = " ".join(words[:6]).strip(" -–—:;,.")
    if len(phrase) < 4:
        return ""
    return phrase[0].upper() + phrase[1:]


def detect_chapters_from_segments(segments: list[tuple[float, str]]) -> list[dict[str, Any]]:
    chapters: list[dict[str, Any]] = []
    last_seen: dict[str, float] = {}

    cleaned_segments = [(start_sec, text.strip()) for start_sec, text in segments if text.strip()]

    for idx, (start_sec, clean) in enumerate(cleaned_segments):
        # Match against both the current segment and a 2-segment sliding window
        # so phrases split across Whisper chunk boundaries are still caught.
        window = clean
        if idx + 1 < len(cleaned_segments) and (cleaned_segments[idx + 1][0] - start_sec) <= 8.0:
            window = f"{clean} {cleaned_segments[idx + 1][1]}"

        for label, pattern, min_gap in CHAPTER_RULES:
            if pattern.search(clean) or pattern.search(window):
                prev = last_seen.get(label)
                if prev is not None and (start_sec - prev) < min_gap:
                    continue

                title = label
                if label == "Public Hearing":
                    m = PUBLIC_HEARING_TOPIC_RE.search(window)
                    if m:
                        topic = _clean_topic_phrase(m.group(1))
                        if topic:
                            title = f"Public Hearing: {topic}"

                # Nudge start 2 seconds earlier so viewer hears the full transition
                chapter_start = max(0, int(round(start_sec)) - 2)
                # Avoid stacking two different chapters within 15 seconds unless one is Call to Order/Pledge
                if chapters and (chapter_start - chapters[-1]["startSeconds"]) < 15 and label not in {"Pledge of Allegiance", "Roll Call"}:
                    continue

                chapters.append({"title": title, "startSeconds": chapter_start})
                last_seen[label] = start_sec
                break

    chapters.sort(key=lambda c: c["startSeconds"])

    # If the first detected chapter starts well into the meeting (>90s) and isn't already Call to Order,
    # add a 0:00 opening anchor so the beginning of the broadcast is always reachable from the chapter list.
    if chapters and chapters[0]["startSeconds"] > 90 and chapters[0]["title"] != "Call to Order":
        chapters.insert(0, {"title": "Opening & Call to Order", "startSeconds": 0})

    # Disambiguate any legitimate repeated titles (e.g., opening & closing Public Comment)
    counts: dict[str, int] = {}
    for ch in chapters:
        counts[ch["title"]] = counts.get(ch["title"], 0) + 1
    seen_counts: dict[str, int] = {}
    for ch in chapters:
        t = ch["title"]
        if counts[t] > 1:
            seen_counts[t] = seen_counts.get(t, 0) + 1
            ch["title"] = f"{t} ({seen_counts[t]})"

    return chapters


def load_station_chapters(station_id: str) -> dict[str, Any]:
    path = CHAPTERS_DIR / f"{station_id}.json"
    if path.exists():
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict) and isinstance(data.get("videos"), dict):
                return data
        except Exception:
            pass
    return {"stationId": station_id, "updatedAt": "", "videos": {}}


def save_station_chapters(station_id: str, doc: dict[str, Any]) -> None:
    CHAPTERS_DIR.mkdir(parents=True, exist_ok=True)
    doc["stationId"] = station_id
    doc["updatedAt"] = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    path = CHAPTERS_DIR / f"{station_id}.json"
    path.write_text(json.dumps(doc, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def extract_audio_mp3_chunks(
    stream_url: str,
    headers: dict[str, str],
    out_dir: Path,
    chunk_seconds: int = 1800,
) -> list[tuple[float, Path]]:
    """Extracts 16 kHz mono 32 kbps MP3 chunks (~7 MB per 30 min) for fast Groq Whisper API uploads."""
    pattern = out_dir / "chunk_%03d.mp3"
    cmd = ["ffmpeg", "-y", "-loglevel", "error"]
    if headers:
        header_lines = "".join(f"{k}: {v}\r\n" for k, v in headers.items())
        cmd += ["-headers", header_lines]
    cmd += [
        "-i", stream_url,
        "-vn",
        "-ac", "1",
        "-ar", "16000",
        "-b:a", "32k",
        "-f", "segment",
        "-segment_time", str(chunk_seconds),
        str(pattern),
    ]
    try:
        res = subprocess.run(cmd, timeout=360, check=False)
        if res.returncode != 0:
            return []
        files = sorted(out_dir.glob("chunk_*.mp3"))
        return [(idx * float(chunk_seconds), f) for idx, f in enumerate(files) if f.stat().st_size > 2000]
    except Exception as exc:
        print(f"  [warn] ffmpeg mp3 chunking failed: {exc}")
        return []


def _multipart_post_json(
    url: str,
    headers: dict[str, str],
    fields: dict[str, str],
    file_field: str,
    file_path: Path,
    mime_type: str = "audio/mpeg",
    timeout: int = 180,
) -> Any:
    boundary = f"----PEGAccessBoundary{os.urandom(8).hex()}"
    parts: list[bytes] = []
    for k, v in fields.items():
        if not v:
            continue
        parts.append(
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="{k}"\r\n\r\n'
            f"{v}\r\n".encode("utf-8")
        )
    parts.append(
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="{file_field}"; filename="{file_path.name}"\r\n'
        f"Content-Type: {mime_type}\r\n\r\n".encode("utf-8")
    )
    parts.append(file_path.read_bytes())
    parts.append(f"\r\n--{boundary}--\r\n".encode("utf-8"))
    body = b"".join(parts)

    req_headers = {
        "User-Agent": "PEGAccess-Transcriber/2.0",
        "Content-Type": f"multipart/form-data; boundary={boundary}",
        "Content-Length": str(len(body)),
    }
    req_headers.update(headers)
    req = urllib.request.Request(url, data=body, headers=req_headers, method="POST")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", errors="replace"))


def transcribe_with_groq(
    stream_url: str,
    headers: dict[str, str],
    tmpdir: Path,
    api_key: str,
    model: str = "whisper-large-v3-turbo",
    vocab_prompt: str = "",
) -> list[dict[str, Any]]:
    chunks = extract_audio_mp3_chunks(stream_url, headers, tmpdir)
    if not chunks:
        return []
    all_segments: list[dict[str, Any]] = []
    api_url = os.environ.get("GROQ_WHISPER_URL", "https://api.groq.com/openai/v1/audio/transcriptions")
    for offset_sec, chunk_path in chunks:
        payload = _multipart_post_json(
            api_url,
            headers={"Authorization": f"Bearer {api_key}"},
            fields={
                "model": model,
                "language": "en",
                "response_format": "verbose_json",
                "prompt": vocab_prompt,
            },
            file_field="file",
            file_path=chunk_path,
        )
        for seg in payload.get("segments") or []:
            text = str(seg.get("text") or "").strip()
            if not text:
                continue
            start = round(offset_sec + float(seg.get("start") or 0.0), 2)
            end = round(offset_sec + float(seg.get("end") or (start + 2.0)), 2)
            all_segments.append({"start": start, "end": max(start + 0.25, end), "text": text})
    return all_segments


def transcribe_with_mlx(
    wav_path: Path,
    model_repo: str = "mlx-community/whisper-large-v3-turbo",
    vocab_prompt: str = "",
) -> list[dict[str, Any]]:
    import mlx_whisper  # type: ignore

    kwargs: dict[str, Any] = {"path_or_hf_repo": model_repo, "language": "en"}
    if vocab_prompt:
        kwargs["initial_prompt"] = vocab_prompt
    result = mlx_whisper.transcribe(str(wav_path), **kwargs)
    out: list[dict[str, Any]] = []
    for seg in result.get("segments") or []:
        text = str(seg.get("text") or "").strip()
        if not text:
            continue
        start = round(float(seg.get("start") or 0.0), 2)
        end = round(float(seg.get("end") or (start + 2.0)), 2)
        out.append({"start": start, "end": max(start + 0.25, end), "text": text})
    return out


def fetch_remote_transcript_ids(media_base: str, station_id: str) -> set[str]:
    url = f"{media_base.rstrip('/')}/media/transcripts/{station_id}/index.json"
    try:
        data = http_get_json(url, timeout=10)
        videos = data.get("videos") if isinstance(data, dict) else None
        if isinstance(videos, dict):
            return set(videos.keys())
    except Exception:
        pass
    return set()


def upload_transcript_to_r2(
    upload_url: str,
    token: str,
    station_id: str,
    video: dict[str, Any],
    segments: list[dict[str, Any]],
    chapters: list[dict[str, Any]],
    engine_label: str,
) -> dict[str, Any]:
    body = json.dumps({
        "stationId": station_id,
        "videoId": video["id"],
        "title": video["title"],
        "language": "en",
        "source": f"mac-{engine_label}",
        "segments": segments,
        "chapters": chapters,
    }).encode("utf-8")
    req = urllib.request.Request(
        upload_url,
        data=body,
        headers={
            "User-Agent": "PEGAccess-Transcriber/2.0",
            "Content-Type": "application/json",
            "Authorization": f"Bearer {token}",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        return json.loads(resp.read().decode("utf-8", errors="replace"))


def resolve_engine(requested: str) -> str:
    if requested != "auto":
        return requested
    if os.environ.get("GROQ_API_KEY", "").strip():
        return "groq"
    try:
        import mlx_whisper  # type: ignore  # noqa: F401
        return "mlx"
    except Exception:
        return "faster-whisper"


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Auto-generate PEGAccess meeting transcripts & chapters (Groq / Apple Silicon MLX / faster-whisper) and upload to Cloudflare R2."
    )
    parser.add_argument("--station", default="", help="Optional station ID to process (blank = all supported stations)")
    parser.add_argument("--max-videos", type=int, default=2, help="Max new videos to transcribe per station per run")
    parser.add_argument("--model", default="", help="Whisper model name (defaults per engine: whisper-large-v3-turbo for groq/mlx, tiny.en for faster-whisper)")
    parser.add_argument("--engine", choices=["auto", "groq", "mlx", "faster-whisper"], default="auto", help="Transcription engine")
    parser.add_argument("--vocab", default="", help="Optional custom town vocabulary prompt (roads, boards, RSA citations)")
    parser.add_argument(
        "--upload-url",
        default=os.environ.get("PEGACCESS_UPLOAD_URL", "https://pegaccess.com/api/transcripts/upload"),
        help="Studio-Web R2 upload endpoint (used when TRANSCRIPT_INGEST_TOKEN is set)",
    )
    parser.add_argument("--no-local-chapters", action="store_true", help="Do not modify local chapters/*.json files (R2 only)")
    parser.add_argument("--force", action="store_true", help="Re-transcribe videos even if already present in chapters or R2")
    args = parser.parse_args()

    if not STATIONS_PATH.exists():
        print(f"stations.json not found at {STATIONS_PATH}", file=sys.stderr)
        return 1

    directory = json.loads(STATIONS_PATH.read_text(encoding="utf-8"))
    stations = directory.get("stations") or []
    if args.station.strip():
        target = args.station.strip().lower()
        stations = [s for s in stations if str(s.get("id", "")).lower() == target]
        if not stations:
            print(f"No station matching '{args.station}' found in stations.json.", file=sys.stderr)
            return 1

    engine = resolve_engine(args.engine)
    groq_api_key = os.environ.get("GROQ_API_KEY", "").strip()
    ingest_token = os.environ.get("TRANSCRIPT_INGEST_TOKEN", "").strip()
    media_base = re.sub(r"/api/transcripts/upload/?$", "", args.upload_url)

    if engine == "groq" and not groq_api_key:
        print("GROQ_API_KEY is required when --engine groq is selected.", file=sys.stderr)
        return 1

    fw_model = None
    if engine == "faster-whisper":
        from faster_whisper import WhisperModel

        model_name = args.model or "tiny.en"
        print(f"Loading faster-whisper model '{model_name}' (CPU int8)...")
        fw_model = WhisperModel(model_name, device="cpu", compute_type="int8")
    elif engine == "groq":
        model_name = args.model or "whisper-large-v3-turbo"
        print(f"Using Groq Whisper API ({model_name})...")
    else:
        model_name = args.model or "mlx-community/whisper-large-v3-turbo"
        print(f"Using Apple Silicon MLX Whisper ({model_name})...")

    if ingest_token:
        print(f"R2 upload enabled -> {args.upload_url}")
    else:
        print("Note: TRANSCRIPT_INGEST_TOKEN not set; saving local chapters only (skipping R2 upload).")

    total_generated = 0

    for station in stations:
        station_id = str(station.get("id") or "").strip().lower()
        if not station_id:
            continue
        videos = fetch_station_videos(station)
        if not videos:
            continue

        doc = load_station_chapters(station_id)
        existing_videos: dict[str, Any] = doc.setdefault("videos", {})
        remote_ids = fetch_remote_transcript_ids(media_base, station_id) if ingest_token else set()

        if args.force:
            pending = videos
        elif ingest_token:
            pending = [v for v in videos if v["id"] not in remote_ids]
        else:
            pending = [v for v in videos if v["id"] not in existing_videos and v["title"] not in existing_videos]

        if not pending:
            print(f"[{station_id}] All recent videos already processed.")
            continue

        town_vocab = args.vocab.strip()
        if not town_vocab:
            muni = str(station.get("municipality") or "").strip()
            state = str(station.get("state") or "").strip()
            if muni:
                town_vocab = f"{muni}, {state}, Selectboard, Planning Board, Zoning Board, Warrant Article, Public Hearing, Non-Public Session."

        print(f"[{station_id}] Processing up to {args.max_videos} of {len(pending)} pending videos...")
        station_changed = False

        for video in pending[: max(1, args.max_videos)]:
            print(f"  -> {video['title']} ({video['id']})")
            with tempfile.TemporaryDirectory() as tmpdir_str:
                tmpdir = Path(tmpdir_str)
                rich_segments: list[dict[str, Any]] = []

                try:
                    if engine == "groq":
                        rich_segments = transcribe_with_groq(
                            video["stream_url"],
                            video.get("headers") or {},
                            tmpdir,
                            api_key=groq_api_key,
                            model=model_name,
                            vocab_prompt=town_vocab,
                        )
                    else:
                        wav_path = tmpdir / "audio.wav"
                        if not extract_audio(video["stream_url"], video.get("headers") or {}, wav_path):
                            print("     Skipped (could not extract audio stream).")
                            continue
                        if engine == "mlx":
                            rich_segments = transcribe_with_mlx(wav_path, model_repo=model_name, vocab_prompt=town_vocab)
                        else:
                            import wave
                            import numpy as np

                            with wave.open(str(wav_path), "rb") as wf:
                                pcm = wf.readframes(wf.getnframes())
                            audio_f32 = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0
                            raw_segments, _info = fw_model.transcribe(
                                audio_f32,
                                beam_size=1,
                                vad_filter=True,
                                vad_parameters={"min_silence_duration_ms": 600},
                                initial_prompt=town_vocab or None,
                            )
                            rich_segments = [
                                {
                                    "start": round(float(seg.start), 2),
                                    "end": round(max(float(seg.start) + 0.25, float(seg.end)), 2),
                                    "text": str(seg.text).strip(),
                                }
                                for seg in raw_segments
                                if str(seg.text).strip()
                            ]
                except Exception as exc:
                    print(f"     [warn] Transcription failed for {video['id']}: {exc}")
                    continue

                if not rich_segments:
                    print("     Skipped (no transcript segments produced).")
                    continue

                chapters = detect_chapters_from_segments([(s["start"], s["text"]) for s in rich_segments])
                print(f"     Transcribed {len(rich_segments)} cues; detected {len(chapters)} chapters.")

                if ingest_token:
                    try:
                        res = upload_transcript_to_r2(
                            args.upload_url,
                            ingest_token,
                            station_id,
                            video,
                            rich_segments,
                            chapters if len(chapters) >= 2 else [],
                            engine,
                        )
                        print(f"     Uploaded to R2: {res.get('jsonPath')} (chaptersSaved={res.get('chaptersSaved')})")
                        total_generated += 1
                    except Exception as exc:
                        print(f"     [warn] R2 upload failed for {video['id']}: {exc}")

                if not args.no_local_chapters and len(chapters) >= 2 and (args.force or video["id"] not in existing_videos):
                    existing_videos[video["id"]] = chapters
                    station_changed = True
                    if not ingest_token:
                        total_generated += 1

        if station_changed and not args.no_local_chapters:
            save_station_chapters(station_id, doc)
            print(f"[{station_id}] Saved chapters/{station_id}.json")

    print(f"Done. Processed {total_generated} video(s).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
