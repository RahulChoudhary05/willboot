Made up for this test set, after a crash we reproduced: npm 12 doesn't run install scripts without approval, so the file
that `build.js` would create is missing. `npm ci` succeeds, the server starts, and the first order crashes.

Checked on 27 December 2026 with Node 24.16.0.
