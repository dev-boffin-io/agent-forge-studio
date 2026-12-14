import React from 'react';
import { AbsoluteFill, Audio, OffthreadVideo, Sequence, interpolate, spring, staticFile, useCurrentFrame, useVideoConfig } from 'remotion';

export type Scene = {
  id: string; kind: 'footage' | 'cartoon' | 'explainer' | 'code' | 'text';
  narration: string; duration: number; transition: string; clip: string | null;
  visual: { title?: string; steps?: string[]; code?: string; file?: string; text?: string };
};
export type Plan = { title: string; videoType: string; aspect: string; fps: number; audio: string | null; scenes: Scene[] };

const SIZES: Record<string, { width: number; height: number }> = {
  '16:9': { width: 1920, height: 1080 }, '9:16': { width: 1080, height: 1920 }, '1:1': { width: 1080, height: 1080 }, '4:5': { width: 1080, height: 1350 },
};
export const sizeFor = (aspect: string) => SIZES[aspect] || SIZES['16:9'];
export const frames = (s: Scene, fps: number) => Math.max(1, Math.round(s.duration * fps));
export const totalFrames = (p: Plan) => p.scenes.reduce((a, s) => a + frames(s, p.fps || 24), 0) || 1;

const FONT = '"Noto Sans Bengali","Noto Sans",system-ui,sans-serif';
const MONO = '"JetBrains Mono","Fira Code",ui-monospace,monospace';
const BG = 'radial-gradient(circle at 30% 20%, #16203a 0%, #0a0e1a 70%)';

const Caption: React.FC<{ text: string }> = ({ text }) => (
  <AbsoluteFill style={{ justifyContent: 'flex-end', alignItems: 'center', padding: 60 }}>
    <div style={{ fontFamily: FONT, fontSize: 52, fontWeight: 800, color: '#fff', textAlign: 'center', textShadow: '0 4px 18px #000', background: 'rgba(0,0,0,.35)', padding: '14px 26px', borderRadius: 18 }}>{text}</div>
  </AbsoluteFill>
);

const ClipScene: React.FC<{ s: Scene }> = ({ s }) => (
  <AbsoluteFill style={{ background: '#000', overflow: 'hidden' }}>
    {s.clip && s.kind === 'cartoon' ? (
      <>
        <OffthreadVideo src={staticFile(s.clip)} muted style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover', filter: 'blur(28px) brightness(.65)', transform: 'scale(1.08)' }} />
        <OffthreadVideo src={staticFile(s.clip)} muted style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'contain' }} />
      </>
    ) : s.clip ? (
      <OffthreadVideo src={staticFile(s.clip)} muted style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
    ) : null}
    <Caption text={s.narration} />
  </AbsoluteFill>
);

const ExplainerScene: React.FC<{ s: Scene }> = ({ s }) => {
  const f = useCurrentFrame(); const { fps, durationInFrames } = useVideoConfig();
  const steps = s.visual.steps || [];
  const per = Math.max(6, Math.floor((durationInFrames * 0.8) / Math.max(1, steps.length)));
  return (
    <AbsoluteFill style={{ background: BG, padding: 70, justifyContent: 'center', fontFamily: FONT }}>
      <div style={{ color: '#ffd23f', fontSize: 70, fontWeight: 900, marginBottom: 50, textAlign: 'center', opacity: interpolate(f, [0, 12], [0, 1], { extrapolateRight: 'clamp' }) }}>{s.visual.title || ''}</div>
      {steps.map((t, i) => {
        const p = spring({ frame: f - 8 - i * per, fps, config: { damping: 14 } });
        const hue = 150 + i * 40;
        return (
          <div key={i} style={{ transform: `translateY(${(1 - p) * 60}px) scale(${0.9 + 0.1 * p})`, opacity: p, margin: '14px 0', padding: '26px 34px', borderRadius: 22, background: `hsl(${hue} 55% 32%)`, color: '#fff', fontSize: 54, fontWeight: 800, display: 'flex', gap: 24, alignItems: 'center' }}>
            <span style={{ background: '#fff', color: `hsl(${hue} 55% 22%)`, borderRadius: 14, width: 70, height: 70, display: 'grid', placeItems: 'center' }}>{i + 1}</span>{t}
          </div>
        );
      })}
    </AbsoluteFill>
  );
};

const CodeScene: React.FC<{ s: Scene }> = ({ s }) => {
  const f = useCurrentFrame(); const { durationInFrames } = useVideoConfig();
  const code = s.visual.code || '';
  const shown = Math.floor(interpolate(f, [6, durationInFrames * 0.8], [0, code.length], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' }));
  const lines = code.slice(0, shown).split('\n');
  return (
    <AbsoluteFill style={{ background: '#05070d', padding: 56, justifyContent: 'center' }}>
      <div style={{ color: '#7ee787', fontFamily: MONO, fontSize: 34, marginBottom: 20 }}>● {s.visual.file || 'code.js'}</div>
      <div style={{ fontFamily: MONO, fontSize: 40, color: '#e6edf3', lineHeight: 1.5, whiteSpace: 'pre' }}>
        {lines.map((l, i) => (<div key={i}><span style={{ color: '#6e7681', marginRight: 24 }}>{String(i + 1).padStart(2, ' ')}</span>{l}{i === lines.length - 1 && f % 16 < 9 ? '▌' : ''}</div>))}
      </div>
      <Caption text={s.narration} />
    </AbsoluteFill>
  );
};

const TextScene: React.FC<{ s: Scene }> = ({ s }) => {
  const f = useCurrentFrame(); const { fps } = useVideoConfig();
  const p = spring({ frame: f, fps, config: { damping: 10 } });
  return (
    <AbsoluteFill style={{ background: BG, justifyContent: 'center', alignItems: 'center', padding: 80 }}>
      <div style={{ fontFamily: FONT, fontSize: 96, fontWeight: 900, color: '#fff', textAlign: 'center', transform: `scale(${0.7 + 0.3 * p})`, opacity: p }}>{s.visual.text || s.narration}</div>
    </AbsoluteFill>
  );
};

const SceneBody: React.FC<{ s: Scene }> = ({ s }) => {
  if (s.kind === 'explainer') return <ExplainerScene s={s} />;
  if (s.kind === 'code') return <CodeScene s={s} />;
  if (s.kind === 'text' && !s.clip) return <TextScene s={s} />;
  return <ClipScene s={s} />;
};

export const SceneVideo: React.FC<{ plan: Plan }> = ({ plan }) => {
  const fps = plan.fps || 24; let from = 0;
  return (
    <AbsoluteFill style={{ background: '#000' }}>
      {plan.scenes.map((s) => {
        const d = frames(s, fps); const el = (<Sequence key={s.id} from={from} durationInFrames={d}><SceneBody s={s} /></Sequence>); from += d; return el;
      })}
      {plan.audio ? <Audio src={staticFile(plan.audio)} /> : null}
    </AbsoluteFill>
  );
};
