import React from 'react';
import { Composition } from 'remotion';
import { SceneVideo, Plan, sizeFor, totalFrames } from './SceneVideo';

const empty: Plan = { title: 'preview', videoType: 'animated-explainer', aspect: '9:16', fps: 24, audio: null, scenes: [
  { id: 's01', kind: 'explainer', narration: 'Preview', duration: 4, transition: 'cut', clip: null, visual: { title: 'HOW IT WORKS', steps: ['firmware', 'GRUB', 'kernel', 'initramfs'] } },
  { id: 's02', kind: 'code', narration: 'Preview', duration: 4, transition: 'cut', clip: null, visual: { file: 'demo.js', code: 'const x = 1;\nfunction go() {\n  return x + 1;\n}' } },
] };

export const Root: React.FC = () => (
  <Composition
    id="SceneVideo"
    component={SceneVideo as unknown as React.FC<Record<string, unknown>>}
    durationInFrames={totalFrames(empty)}
    fps={empty.fps}
    width={sizeFor(empty.aspect).width}
    height={sizeFor(empty.aspect).height}
    defaultProps={{ plan: empty }}
    calculateMetadata={({ props }) => {
      const plan = (props as unknown as { plan: Plan }).plan;
      const s = sizeFor(plan.aspect);
      return { durationInFrames: totalFrames(plan), fps: plan.fps || 24, width: s.width, height: s.height };
    }}
  />
);
