// Shared paths for the acceptance gates.
//
// The gates started life in D:\tmp\epub-verify, where every absolute path was
// someone else's machine. They now live next to the frontend they exercise, and
// the only things still outside the repo are the screenshots they write (and,
// for the device gates, a phone).
const path = require('path');

const DIR = __dirname;

module.exports = {
  DIR,
  // Mock data the gates answer the host bridge from.
  FIXTURES: process.env.EPUBMAKER_GATE_FIXTURES || path.join(DIR, 'fixtures.json'),
  // Screenshots: gitignored, and overridable when you want to compare runs.
  SHOTS: process.env.EPUBMAKER_GATE_SHOTS || path.join(DIR, 'shots'),
  // Anything else a gate wants to write and forget.
  TMP: process.env.EPUBMAKER_GATE_TMP || path.join(DIR, 'tmp'),
};
