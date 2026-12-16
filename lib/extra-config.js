'use strict';
const cfg = require('./config');
module.exports = {
  websearch: { provider: 'exa' },
  renderUrl: process.env.YT_RENDER_URL || 'http://127.0.0.1:8102',
  ttsUrl: process.env.YT_TTS_URL || 'http://127.0.0.1:8101',
  captionsUrl: process.env.YT_CAPTIONS_URL || 'http://127.0.0.1:8103',
  graphicsUrl: process.env.YT_GRAPHICS_URL || 'http://127.0.0.1:8104',
  blenderUrl: process.env.YT_BLENDER_URL || 'http://127.0.0.1:8105',
  desktopUrl: process.env.YT_DESKTOP_URL || 'http://127.0.0.1:8106',
  pixabayKey: process.env.PIXABAY_API_KEY || '',
  youtube: {
    clientId: process.env.YOUTUBE_CLIENT_ID || '',
    clientSecret: process.env.YOUTUBE_CLIENT_SECRET || '',
    redirectUri: process.env.YOUTUBE_REDIRECT_URI || 'http://localhost:4312/auth/youtube/callback',
  },
  publish: { allow: false, autoPublish: false },   // publishing to YouTube always requires explicit consent
};
