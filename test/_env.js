'use strict';
// shared test setup: isolated workspace + studio home
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'afs-home-'));
process.env.OLLAMA_STUDIO_HOME = home;
process.env.YOUTUBE_STUDIO_CONFIG = path.join(home, 'config.json');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'afs-work-'));
require('../lib/config').setWorkDir(work);
module.exports = { home, work };
