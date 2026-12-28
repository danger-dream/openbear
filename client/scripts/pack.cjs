'use strict';
// Keep the shared runtime recipe and its core/node checks intact. macOS uses
// the project afterPack hook for both release and development builds.
if ((process.argv[2] || process.platform) === 'darwin') {
  for (const name of Object.keys(process.env)) {
    if (/^(?:CSC_|APPLE_|MAC_CSC_|OBD_ADHOC$)/.test(name)) delete process.env[name];
  }
  process.env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
}
require('./package.cjs');
