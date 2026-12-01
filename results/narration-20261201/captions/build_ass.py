#!/usr/bin/env python3
"""Build measured Korean ASS captions without changing cue text or timing.

Usage:
  PYTHONPATH=/tmp/bnc-video-captions/lib python3 build_ass.py \
    --cues cues.json --output captions.ass --metrics caption-layout.json

Input: a JSON array (or {"cues": [...]}) of {start, end, text, ...} in
final-video seconds. This module deliberately does not infer audio timing.
Fonts must be passed to libass through its fontsdir option when rendering.
"""

import argparse
import hashlib
import json
import math
import re
from dataclasses import asdict, dataclass
from pathlib import Path

from PIL import ImageFont


DEFAULT_FONT = "/home/gangryun/BNC-WL-cancellation/web/fonts/NanumBarunGothic.ttf"


@dataclass
class Layout:
    width: int = 1920
    height: int = 1032
    font_size: int = 44
    max_width: int = 1380  # Includes box padding, stroke, and synthetic bold.
    bottom_margin: int = 36
    padding_x: int = 20
    padding_y: int = 10
    line_height: int = 54
    outline: float = 1.3
    shadow: float = 0.6
    corner_radius: int = 7
    synthetic_bold_guard: int = 6


def ass_time(seconds):
    """Use one absolute centisecond rounding policy for both cue boundaries."""
    cs = int(math.floor(float(seconds) * 100 + 0.5))
    return f"{cs // 360000}:{cs // 6000 % 60:02d}:{cs // 100 % 60:02d}.{cs % 100:02d}"


def protect_units(text):
    """Keep a number with its unit, and keep the chain name together."""
    words = text.split()
    groups = []
    i = 0
    while i < len(words):
        word = words[i]
        if i + 1 < len(words):
            following = words[i + 1]
            number = re.fullmatch(r"[+-]?(?:\d+(?:[.,]\d+)*|\d*\.\d+)", word)
            unit = re.fullmatch(r"(?:wWL|WL|초|분|건|개|명|원|%)[가-힣]*[,.!?]?", following)
            chain = word == "체인" and re.fullmatch(r"[AB][가-힣]*[,.!?]?", following)
            compound = (word, following) in {
                ("감시", "서버는"), ("감시", "서버가"), ("감시", "서버와"),
                ("취소", "거래를"), ("취소", "거래가"), ("대기", "시간입니다."),
                ("대기", "시간"), ("대기", "시간의"), ("대기", "시간을"),
                ("원본", "거래와"), ("원본", "거래가"), ("반환", "청구가"),
                ("발행", "청구를"), ("반환", "실행"), ("브라우저", "지갑이"),
            }
            if (number and unit) or chain or compound:
                groups.append(word + " " + following)
                i += 2
                continue
        groups.append(word)
        i += 1
    return groups


def measured_width(font, text, layout):
    left, _, right, _ = font.getbbox(text, stroke_width=math.ceil(layout.outline))
    return max(float(font.getlength(text)), right - left) + layout.synthetic_bold_guard


def wrap_text(text, font, layout):
    """Find a natural one/two-line break; never discard or paraphrase words."""
    groups = protect_units(text)
    plain = " ".join(groups)
    available = layout.max_width - 2 * layout.padding_x
    if measured_width(font, plain, layout) <= available:
        return [plain]
    options = []
    for split in range(1, len(groups)):
        first, second = " ".join(groups[:split]), " ".join(groups[split:])
        w1, w2 = measured_width(font, first, layout), measured_width(font, second, layout)
        if max(w1, w2) > available:
            continue
        # Keep Korean clauses intact when a comma/end marker gives a useful
        # boundary. A tiny orphan or lone technical unit is strongly penalized.
        ratio = min(w1, w2) / max(w1, w2)
        score = abs(w1 - w2)
        if first.endswith((",", ".", "?", "!")):
            score -= 80
        if re.search(r"(?:하면|되면|뒤|후|동안|때|보내며|있도록|위해)$", first):
            score -= 35
        if ratio < 0.45 or len(groups[split:]) == 1 or len(groups[:split]) == 1:
            score += 800
        options.append((score, first, second))
    if not options:
        raise ValueError(f"Cue does not fit two measured lines at {layout.font_size}px: {text!r}. Regroup using real speech boundaries; do not estimate new timings.")
    _, first, second = min(options)
    assert " ".join([first, second]) == plain
    return [first, second]


def escaped_ass(text):
    # Approved narration currently contains no ASS control characters. Reject
    # them instead of silently changing content or allowing style injection.
    if any(c in text for c in "{}\\"):
        raise ValueError("Caption text contains an ASS control character; encode it explicitly before rendering.")
    return text


def rounded_rectangle(width, height, radius):
    r = min(radius, width / 2, height / 2)
    k = 0.55228475
    f = lambda x: f"{x:.2f}".rstrip("0").rstrip(".")
    p = [
        f"m {f(r)} 0 l {f(width-r)} 0",
        f"b {f(width-r+k*r)} 0 {f(width)} {f(r-k*r)} {f(width)} {f(r)}",
        f"l {f(width)} {f(height-r)}",
        f"b {f(width)} {f(height-r+k*r)} {f(width-r+k*r)} {f(height)} {f(width-r)} {f(height)}",
        f"l {f(r)} {f(height)}",
        f"b {f(r-k*r)} {f(height)} 0 {f(height-r+k*r)} 0 {f(height-r)}",
        f"l 0 {f(r)} b 0 {f(r-k*r)} {f(r-k*r)} 0 {f(r)} 0",
    ]
    return " ".join(p)


def build_ass(cues, font_path, layout=None, font_name=None, duration=None):
    layout = layout or Layout()
    font_path = Path(font_path).resolve()
    font = ImageFont.truetype(str(font_path), layout.font_size)
    family, style = font.getname()
    family = font_name or family
    if "," in family:
        raise ValueError("ASS font family cannot contain commas")
    header = f"""[Script Info]
Title: WL bridge Korean narration captions
ScriptType: v4.00+
PlayResX: {layout.width}
PlayResY: {layout.height}
WrapStyle: 2
ScaledBorderAndShadow: yes
YCbCr Matrix: TV.709

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Caption,{family},{layout.font_size},&H00FFFFFF,&H00FFFFFF,&H00202020,&H70000000,-1,0,0,0,100,100,0,0,1,{layout.outline},{layout.shadow},5,0,0,0,1
Style: Plate,{family},{layout.font_size},&H38171717,&H38171717,&HFF000000,&HFF000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""
    report = {
        "layout": asdict(layout), "font": {"path": str(font_path), "family": family, "style": style,
            "sha256": hashlib.sha256(font_path.read_bytes()).hexdigest(), "synthetic_bold": True},
        "timing_policy": "Input final-video cue intervals preserved; absolute ASS centisecond rounding only.",
        "timing_source": "Caller supplied. This builder performs no transcription or alignment.",
        "listening_review": "not_performed", "warnings": [], "cues": [],
    }
    events = []
    previous_end = 0.0
    for index, cue in enumerate(cues):
        start, end = float(cue["start"]), float(cue["end"])
        text = cue.get("text", cue.get("display_text"))
        if not isinstance(text, str) or not text.strip():
            raise ValueError(f"Cue {index + 1}: missing text")
        if not (math.isfinite(start) and math.isfinite(end) and 0 <= start < end):
            raise ValueError(f"Cue {index + 1}: invalid interval {start}, {end}")
        if start < previous_end - 1e-6:
            raise ValueError(f"Cue {index + 1}: overlaps the previous primary caption")
        if duration is not None and end > duration + 1e-6:
            raise ValueError(f"Cue {index + 1}: extends beyond media duration")
        if ass_time(start) == ass_time(end):
            raise ValueError(f"Cue {index + 1}: interval vanishes at ASS time precision")
        previous_end = end
        lines = wrap_text(text, font, layout)
        line_widths = [measured_width(font, line, layout) for line in lines]
        box_width = math.ceil(max(line_widths) + 2 * layout.padding_x)
        box_height = layout.line_height * len(lines) + 2 * layout.padding_y
        left = (layout.width - box_width) / 2
        bottom = layout.height - layout.bottom_margin
        top = bottom - box_height
        right = left + box_width
        assert box_width <= layout.max_width and left >= 0 and top >= 0
        # At the default geometry this guarantees right <= 1650, preserving
        # the observed 1700–1840px bottom-right prototype action controls.
        drawing = rounded_rectangle(box_width, box_height, layout.corner_radius)
        interval = f"{ass_time(start)},{ass_time(end)}"
        events.append(f"Dialogue: 0,{interval},Plate,,0,0,0,,{{\\an7\\pos({left:.2f},{top:.2f})\\p1\\bord0\\shad0}}{drawing}{{\\p0}}")
        line_bounds = []
        for line_index, line in enumerate(lines):
            cy = top + layout.padding_y + layout.line_height * (line_index + 0.5)
            x = layout.width / 2
            events.append(f"Dialogue: 1,{interval},Caption,,0,0,0,,{{\\an5\\pos({x:.2f},{cy:.2f})\\q2}}{escaped_ass(line)}")
            ink = font.getbbox(line, stroke_width=math.ceil(layout.outline))
            line_bounds.append({"text": line, "anchor": [x, cy], "measured_width": round(line_widths[line_index], 2), "pillow_ink_box": list(ink)})
        normalized = " ".join(text.split())
        assert " ".join(lines) == normalized
        seconds = end - start
        cps = len(normalized) / seconds
        cue_report = {"id": cue.get("id", index + 1), "start": start, "end": end, "text": text,
            "lines": lines, "line_metrics": line_bounds, "box_bounds": [left, top, right, bottom],
            "center_x": layout.width / 2, "characters_per_second": round(cps, 2)}
        report["cues"].append(cue_report)
        if seconds < 0.8:
            report["warnings"].append({"id": cue_report["id"], "reason": "shorter_than_0.8_seconds"})
        if cps > 20:
            report["warnings"].append({"id": cue_report["id"], "reason": "more_than_20_characters_per_second", "cps": round(cps, 2)})
    return header + "\n".join(events) + "\n", report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cues", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--font", default=DEFAULT_FONT, type=Path)
    parser.add_argument("--font-name")
    parser.add_argument("--metrics", type=Path)
    parser.add_argument("--width", type=int, default=1920)
    parser.add_argument("--height", type=int, default=1032)
    parser.add_argument("--font-size", type=int, default=44)
    parser.add_argument("--max-width", type=int, default=1380)
    parser.add_argument("--bottom-margin", type=int, default=36)
    parser.add_argument("--duration", type=float)
    args = parser.parse_args()
    payload = json.loads(args.cues.read_text(encoding="utf-8"))
    cues = payload["cues"] if isinstance(payload, dict) else payload
    layout = Layout(width=args.width, height=args.height, font_size=args.font_size,
        max_width=args.max_width, bottom_margin=args.bottom_margin,
        line_height=round(args.font_size * 54 / 44))
    ass, report = build_ass(cues, args.font, layout, args.font_name, args.duration)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(ass, encoding="utf-8")
    metrics = args.metrics or args.output.with_suffix(".layout.json")
    metrics.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"ass": str(args.output), "metrics": str(metrics), "cue_count": len(cues),
        "warning_count": len(report["warnings"]), "max_right_edge": max((c["box_bounds"][2] for c in report["cues"]), default=0)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
