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
  // Read-only inputs a gate loads from disk and never writes back. One file:
  // the real chapter six gates read to exercise the reading surface, because a
  // synthetic paragraph does not have the sentence the word-sheet assertions
  // measure. It used to sit in D:\tmp, which is why those gates were silently
  // dead for anyone who was not on that machine.
  DATA: process.env.EPUBMAKER_GATE_DATA || path.join(DIR, 'data'),
  // Screenshots: gitignored, and overridable when you want to compare runs.
  SHOTS: process.env.EPUBMAKER_GATE_SHOTS || path.join(DIR, 'shots'),
  // Anything else a gate wants to write and forget.
  TMP: process.env.EPUBMAKER_GATE_TMP || path.join(DIR, 'tmp'),
};
