'use strict';

// editor-flow — the instructions that make the Editor agent run the whole "topic → finished timeline" flow by itself.
//
//   new project (topic) → script → voiceover → temporary footage folder → as many clips as the script needs →
//   frame-aware matching (each spoken sentence gets the clip/frame window that fits it) → clips placed directly
//   on the timeline → the person presses Export → the temporary folder is deleted automatically.

const tempwork = require('./tempwork');

/** First message sent to the agent when a project is started from a topic. */
function kickoffPrompt({ topic, script = '', temp, projectId }) {
  const lines = [
    `Start this editor project from the topic: "${topic}".`,
    '',
    'Work directly in the project (project_edit applies live). Do the whole flow without asking me questions, in this order, keeping a todo list:',
    script
      ? '1. Use the script below as the narration (split it into sentences; do not rewrite it).'
      : '1. Write a short narration script about the topic (spoken sentences only, in the topic\'s language). Save it to projects/' + projectId + '/script.md.',
    '2. tts_synth the narration to projects/' + projectId + '/assets/voice.mp3 (keep the returned duration and segments).',
    '3. footage_gather with the script: it downloads as much footage as the script needs into the temporary folder ' + (temp && temp.footageRel ? '(' + temp.footageRel + ')' : '') + ' — do not copy clips anywhere else.',
    '4. footage_match with apply=true and the voiceover file (audio=projects/' + projectId + '/assets/voice.mp3): it uses the real pauses to time the sentences, looks at the frames of the clips and places short clip/frame windows for every sentence on the video track at the exact frame.',
    '5. Add the voiceover on the voice track with project_edit, plus short on-screen text clips in the narration language. Animate them with effects.animation (pop, slideUp, slideSide, wordPop, typewriter, wipe, zoomBlur, stamp or bounce) and keep effects.bg empty for clean kinetic captions. Then project_get and tell me briefly what is on the timeline.',
    '',
    'Do not render in this chat. When I press Export and the final video is ready, the temporary footage folder is deleted automatically to save storage.',
  ];
  if (script) lines.push('', 'SCRIPT:', script.slice(0, 20000));
  return lines.join('\n');
}

/** Extra system-prompt section for editor chats and for chats that assemble a video. */
function systemSection({ projectId = null } = {}) {
  const parts = [
    'VIDEO ASSEMBLY FLOW (applies to editor projects and to normal chats that build a video):',
    '- Footage is downloaded ONLY into a temporary folder (autoforge-tmp/…), as many clips as the script needs: use footage_gather (per-sentence search) — find_stock_footage / footage_import also write there.',
    '- Placement is frame-aware: footage_match gives every spoken sentence the clip and the frame window that fits it, snapped to whole frames at the project fps. Use it instead of placing clips by hand; fix individual clips afterwards with project_edit.',
    '- When the FINAL video is ready (Editor export or render_video) the temporary folder is deleted automatically. Never copy footage out of it to keep it; temp_status shows what is stored, temp_cleanup deletes it early.',
    '- Editor text clips are rendered with libass, not drawtext, so Bengali and other complex scripts shape correctly. Prefer effects.animation over a background box: use one of pop, slideUp, slideSide, wordPop, typewriter, wipe, zoomBlur, stamp, bounce with effects.bg empty.',
  ];
  if (projectId) {
    const found = tempwork.findForProject(projectId);
    if (found) parts.push(`- This project\'s temporary footage folder: ${found.dirRel} (${(tempwork.sizeOf(found.dir).bytes / 1048576).toFixed(1)} MB).`);
    else {
      const gone = tempwork.tombstone(`proj-${tempwork.safeId(projectId)}`);
      if (gone) parts.push(`- The temporary footage of this project was deleted after the final export (${new Date(gone.cleanedAt).toDateString()}). Clips on the timeline that point into it are offline: to edit further, run footage_gather + footage_match again.`);
    }
  }
  return parts.join('\n');
}

module.exports = { kickoffPrompt, systemSection };
