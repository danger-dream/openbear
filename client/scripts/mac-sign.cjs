'use strict';
const path = require('node:path');

// electron-builder 26 looks for a certificate *containing* '-' before using
// its ad-hoc fallback, even with automatic discovery disabled. Disable its
// signer entirely and run the mandatory signing step here, before DMG creation.
module.exports = async function afterPack({electronPlatformName, appOutDir, packager}) {
  if (electronPlatformName !== 'darwin') return;
  const mac = packager.platformSpecificBuildOptions;
  if (mac.identity !== null || mac.notarize !== false || packager.config.dmg.sign !== false) {
    throw Error('macOS 只允许无身份签名，请使用 npm run pack -- darwin arm64');
  }
  const app = path.join(appOutDir, packager.appInfo.productFilename + '.app');
  const node = path.join(app, 'Contents/Resources/node/openbear-node');
  const entitlements = require.resolve('app-builder-lib/templates/entitlements.mac.plist');
  await require('@electron/osx-sign').signApp({
    app, platform: 'darwin', identity: '-', identityValidation: false,
    preEmbedProvisioningProfile: false, preAutoEntitlements: false, strictVerify: true,
    ignore: file => file === node, // Already signed; preserve the pinned node bytes.
    optionsForFile: () => ({hardenedRuntime: true, entitlements, timestamp: 'none'}),
  });
};
