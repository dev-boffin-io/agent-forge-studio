'use strict';

// pipeline_defs — the data that describes WHICH steps a video goes through and WHAT KIND of video it is.
// Nothing here runs anything: lib/studio-flow.js reads these tables.

/** The studio flow: research -> proposal -> script -> scene_plan -> assets -> edit -> compose. */
const STUDIO_STEPS = [
  { id: 'research', label: 'Researching the idea', skill: 'vid-research' },
  { id: 'proposal', label: 'Writing the proposal', skill: 'vid-proposal' },
  { id: 'script', label: 'Writing the script', skill: 'yt-script' },
  { id: 'scene_plan', label: 'Planning the scenes', skill: 'vid-scene-plan' },
  { id: 'assets', label: 'Making voice and visuals', skill: null },
  { id: 'edit', label: 'Assembling the edit', skill: null },
  { id: 'compose', label: 'Composing the final video', skill: null },
];

/** Scene kinds a scene_plan may use (see lib/scene-plan.js). */
const SCENE_KINDS = ['footage', 'cartoon', 'explainer', 'code', 'text', 'illustrated'];

/**
 * Video types. `kinds` is the mix the planner prefers; `skill` is loaded into the proposal / plan prompts;
 * `sceneSeconds` is the target length of one scene; `voice` selects single narrator vs. dialogue audio.
 */
const VIDEO_TYPES = {
  'animated-explainer': {
    label: 'Animated explainer', skill: 'vid-animated-explainer',
    kinds: ['explainer', 'text', 'code'], aspect: '9:16', sceneSeconds: 5, voice: 'narrator',
    hint: 'a concept broken into labelled steps / layers / flows that appear one after another (Linux boot, OSI model)',
  },
  cinematic: {
    label: 'Cinematic', skill: 'vid-cinematic',
    kinds: ['footage', 'text'], aspect: '16:9', sceneSeconds: 4, voice: 'narrator',
    hint: 'slow, atmospheric stock/3D shots, few words, big titles, music-led',
  },
  'documentary-montage': {
    label: 'Documentary montage', skill: 'vid-documentary-montage',
    kinds: ['footage', 'text', 'explainer'], aspect: '16:9', sceneSeconds: 3.5, voice: 'narrator',
    hint: 'fast cuts of real footage over a narrated argument, lower-third facts and dates',
  },
  'story-explainer': {
    label: 'Illustrated story explainer', skill: 'vid-story-explainer',
    kinds: ['illustrated', 'text'], aspect: '9:16', sceneSeconds: 5.5, voice: 'narrator',
    hint: 'a concept told as a short story with painted characters: one generated picture per scene, slow camera moves, rain / fire / fireflies, word captions (Sodium and Chlorine fall in love and become salt)',
  },
  'cartoon-dialogue': {
    label: 'Cartoon dialogue', skill: 'vid-cartoon-dialogue',
    kinds: ['cartoon', 'text'], aspect: '9:16', sceneSeconds: 4, voice: 'dialogue',
    hint: 'two or three cartoon characters talking in one location (Boss vs Employee, Sarkari vs Private school)',
  },
  'code-explainer': {
    label: 'Code explainer', skill: 'vid-code-explainer',
    kinds: ['code', 'explainer', 'text'], aspect: '9:16', sceneSeconds: 5, voice: 'narrator',
    hint: 'code typed line by line next to what it does (Gravity Flip, fastboot flash)',
  },
};

/** Pipelines selectable by name. `classic` is the original 7-step Auto-Forge (lib/autoforge.js). */
const PIPELINES = {
  classic: { label: 'Classic Auto-Forge', steps: ['idea', 'script', 'voice', 'footage', 'render', 'thumbnail', 'upload'] },
  studio: { label: 'Studio (scene-planned)', steps: STUDIO_STEPS.map((s) => s.id) },
};

function resolveVideoType(name) {
  const key = String(name || '').trim().toLowerCase();
  return VIDEO_TYPES[key] ? { id: key, ...VIDEO_TYPES[key] } : null;
}

/** Cheap keyword guess used when the model's proposal does not name a (valid) type. Always returns a type id. */
function guessVideoType(idea) {
  const t = String(idea || '').toLowerCase();
  if (/love story|storybook|story[- ]?telling|illustrat|fairy ?tale|গল্প|কাহিনী|প্রেমের/.test(t)) return 'story-explainer';
  if (/\bvs\b|boss|office|school|funny|comedy|cartoon|মজা|কার্টুন|স্কুল|অফিস/.test(t)) return 'cartoon-dialogue';
  if (/\bcode\b|function|python|javascript|script|bug|algorithm|কোড|প্রোগ্রাম/.test(t)) return 'code-explainer';
  if (/\bhow\b|explain|boot|osi|network|kernel|layers?|works?|কীভাবে|কিভাবে|ব্যাখ্যা/.test(t)) return 'animated-explainer';
  if (/history|war|documentary|story of|ইতিহাস|যুদ্ধ/.test(t)) return 'documentary-montage';
  return 'cinematic';
}

function listVideoTypes() { return Object.keys(VIDEO_TYPES).map((id) => ({ id, label: VIDEO_TYPES[id].label, hint: VIDEO_TYPES[id].hint })); }

module.exports = { STUDIO_STEPS, SCENE_KINDS, VIDEO_TYPES, PIPELINES, resolveVideoType, guessVideoType, listVideoTypes };
