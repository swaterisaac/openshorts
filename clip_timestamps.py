"""Append the clip's start timestamp to its generated descriptions.

The timestamp is absolute seconds from the original source video, shown both as
a clock value (YouTube-style) and as the elapsed minute mark, so the creator can
find the same moment in the original stream.
"""
import re


def annotate_clip_start_times(clips_data):
    if not isinstance(clips_data, dict):
        return clips_data
    for clip in clips_data.get("shorts") or []:
        if not isinstance(clip, dict):
            continue
        try:
            total = max(0, int(float(clip.get("start") or 0)))
        except (TypeError, ValueError):
            total = 0
        hours, rem = divmod(total, 3600)
        minutes, seconds = divmod(rem, 60)
        clock = (f"{hours}:{minutes:02d}:{seconds:02d}" if hours
                 else f"{minutes}:{seconds:02d}")
        elapsed_minutes = total // 60
        mark = (f"⏱ Starts at {clock} — minute {elapsed_minutes}:{seconds:02d} "
                "into the original video.")
        for key in ("video_description_for_tiktok",
                    "video_description_for_instagram"):
            text = re.sub(r"\n*⏱ Starts at [^\n]*", "", str(clip.get(key) or "")).strip()
            clip[key] = f"{text}\n\n{mark}" if text else mark
    return clips_data
