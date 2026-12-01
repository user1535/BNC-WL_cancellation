#!/usr/bin/env python3
"""Align the approved spoken script against the existing final audio, locally.

This does not change the narration. Sentence boundaries come from Whisper's
acoustic token alignment, refined only against measured silence/onset frames.
"""
import argparse
import json
import os
from pathlib import Path
import re
import socket
import subprocess

os.environ['HF_HUB_OFFLINE'] = '1'
os.environ['HF_HUB_DISABLE_TELEMETRY'] = '1'
def deny(*args, **kwargs):
    raise RuntimeError('Network disabled during local alignment')
socket.create_connection = deny

import numpy as np
from faster_whisper import WhisperModel
from faster_whisper.audio import pad_or_trim
from faster_whisper.tokenizer import Tokenizer

def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--source', type=Path, required=True)
    p.add_argument('--model', type=Path, required=True, help='Existing local faster-whisper-base model folder; never downloads')
    p.add_argument('--script', type=Path, default=Path(__file__).resolve().parent/'approved-script.json')
    p.add_argument('--output-dir', type=Path, default=Path(__file__).resolve().parent)
    p.add_argument('--ffmpeg', default='ffmpeg')
    args=p.parse_args()
    clips = json.loads(args.script.read_text())
    raw = subprocess.check_output([args.ffmpeg, '-v', 'error', '-threads', '4', '-i', str(args.source), '-vn', '-ac', '1', '-ar', '16000', '-f', 'f32le', '-'])
    audio = np.frombuffer(raw, dtype=np.float32).copy()
    model = WhisperModel(str(args.model), device='cpu', compute_type='int8', cpu_threads=4, num_workers=1, local_files_only=True)
    tokenizer = Tokenizer(model.hf_tokenizer, model.model.is_multilingual, task='transcribe', language='ko')
    report = {'source':str(args.source), 'engine':'faster-whisper-base acoustic forced alignment', 'local_only':True, 'listening_review':'not_performed', 'clips':[], 'cues':[]}
    for clip in clips:
        offset, stop = clip['start'], clip['end']
        chunk = audio[round(offset*16000):round(stop*16000)]
        features = model.feature_extractor(chunk)
        frames = min(features.shape[-1]-1, model.feature_extractor.nb_max_frames)
        encoded = model.encode(pad_or_trim(features))
        tokens = tokenizer.encode(' '+clip['spoken_text'])
        words = model.find_alignment(tokenizer, [tokens], encoded, frames)[0]
        aligned = []
        for w in words:
            aligned.append({'word':w['word'], 'start':round(offset+float(w['start']),3), 'end':round(offset+float(w['end']),3), 'probability':round(float(w['probability']),5)})
        # Keep final acoustic word alignment as reusable evidence. Real waveform
        # energy at 10 ms resolution removes silence assigned to initial tokens.
        frame_count = len(chunk)//160
        rms = np.sqrt(np.mean(chunk[:frame_count*160].reshape(-1,160)**2,axis=1))
        active = np.where(rms > 0.004)[0]*0.01 + offset
        spoken_sentences = re.split(r'(?<=[.!?])\s+',clip['spoken_text'])
        display_sentences = re.split(r'(?<=[.!?])\s+',clip['display_text'])
        assert len(spoken_sentences)==len(display_sentences)
        wi = 0
        for spoken, display in zip(spoken_sentences,display_sentences):
            selected=[]
            while wi < len(aligned):
                selected.append(aligned[wi]); wi+=1
                if aligned[wi-1]['word'].rstrip().endswith(('.', '!', '?')):
                    break
            assert selected
            content_words=[w for w in selected if re.search(r'[가-힣A-Za-z0-9]',w['word'])]
            initial, final = content_words[0]['start'], content_words[-1]['end']
            # First token can stretch backwards through a pause. Use the first
            # measured sound within that token's interval as the cue's onset.
            onset_candidates=active[(active>=initial-0.01)&(active<=selected[0]['end']+0.01)]
            onset = float(onset_candidates[0]) if len(onset_candidates) else initial
            start = max(offset, onset-0.06)
            end = min(stop, final+0.20)
            cue={'id':len(report['cues'])+1,'clip_id':clip['id'],'start':round(start,3),'end':round(end,3),'text':display,'spoken_text':spoken,'aligned_first_word':content_words[0],'aligned_last_word':content_words[-1],'timing_source':'approved-script acoustic token alignment; measured 10ms waveform onset; 200ms end hold; punctuation-only tokens excluded'}
            report['cues'].append(cue)
        report['clips'].append({'id':clip['id'],'start':offset,'end':stop,'words':aligned})
    # Preserve every phrase's onset and remove only caption hold overlap.
    for a,b in zip(report['cues'],report['cues'][1:]):
        a['end']=min(a['end'],b['start'])
        assert a['start']<a['end']<=b['start']
    (args.output_dir/'approved-alignment.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
    (args.output_dir/'cues.json').write_text(json.dumps(report['cues'],ensure_ascii=False,indent=2)+'\n')
    for c in report['cues']:
        print(f"{c['start']:6.2f}-{c['end']:6.2f} {c['text']}")

if __name__=='__main__':
    main()
