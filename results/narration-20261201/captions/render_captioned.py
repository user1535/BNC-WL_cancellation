#!/usr/bin/env python3
"""Render burned-in bottom captions over the existing narration MP4.

Requires FFmpeg with libass/libx264 and Python Pillow. The existing AAC audio
is stream-copied. Video keeps its geometry and playback speed, sampled at
30 fps so caption boundaries also render during static source VFR frames.
"""
import argparse
import json
from pathlib import Path
import subprocess

from build_ass import build_ass, Layout

def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--source',type=Path,default=Path(__file__).resolve().parent.parent/'wl-bridge-korean-narration.mp4')
    p.add_argument('--ffmpeg',default='ffmpeg')
    p.add_argument('--output',type=Path,default=Path(__file__).resolve().parent.parent/'wl-bridge-korean-captioned.mp4')
    args=p.parse_args()
    root=Path(__file__).resolve().parent
    cues=json.loads((root/'cues.json').read_text())
    style=json.loads((root/'style.json').read_text())
    ass,layout=build_ass(cues,root/'fonts'/'NanumBarunGothic.ttf',Layout(**style),duration=110.48)
    (root/'captions.ass').write_text(ass,encoding='utf-8')
    (root/'caption-layout.json').write_text(json.dumps(layout,ensure_ascii=False,indent=2)+'\n')
    def tc(t,separator):
        ms=round(t*1000)
        return f'{ms//3600000:02d}:{ms//60000%60:02d}:{ms//1000%60:02d}{separator}{ms%1000:03d}'
    srt='\n'.join(f"{i}\n{tc(c['start'],',')} --> {tc(c['end'],',')}\n{chr(10).join(l['lines'])}\n" for i,(c,l) in enumerate(zip(cues,layout['cues']),1))
    vtt='WEBVTT\n\n'+'\n'.join(f"{tc(c['start'],'.')} --> {tc(c['end'],'.')}\n{chr(10).join(l['lines'])}\n" for c,l in zip(cues,layout['cues']))
    (root/'captions.srt').write_text(srt,encoding='utf-8')
    (root/'captions.vtt').write_text(vtt,encoding='utf-8')
    # cwd keeps the libass filename/filter arguments portable and unambiguous.
    command=[args.ffmpeg,'-hide_banner','-nostdin','-y','-threads','4','-filter_threads','2','-i',str(args.source.resolve()),
      '-vf','fps=30,ass=captions.ass:fontsdir=fonts',
      '-map','0:v:0','-map','0:a:0','-c:v','libx264','-preset','fast','-crf','18',
      '-threads','4','-pix_fmt','yuv420p','-c:a','copy','-movflags','+faststart',str(args.output.resolve())]
    (root/'render-command.json').write_text(json.dumps(command,ensure_ascii=False,indent=2)+'\n')
    with (root/'render.log').open('w') as log:
      subprocess.run(command,cwd=root,stdout=log,stderr=log,check=True)
    print(json.dumps({'output':str(args.output),'bytes':args.output.stat().st_size,'cue_count':len(cues)}))

if __name__=='__main__':
    main()
