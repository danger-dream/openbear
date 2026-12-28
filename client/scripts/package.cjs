const {build,Platform,Arch}=require('electron-builder');
const fs=require('node:fs');
const path=require('node:path');
const {createHash}=require('node:crypto');
const {runtimeHash}=require('./runtime.cjs');
const {inspect,hash}=require('../runtime/verify.cjs');
process.chdir(path.resolve(__dirname,'..'));
require('./assets.cjs');
const [platform=process.platform,arch=process.arch,...formats]=process.argv.slice(2);
const target=`${platform==='win32'?'windows':platform}-${arch==='x64'?'amd64':arch}`;
const systems={win32:Platform.WINDOWS,linux:Platform.LINUX,darwin:Platform.MAC};
const defaults={win32:['nsis'],linux:['deb','rpm','AppImage'],darwin:['dmg']};
const name='openbear-node-'+target+(platform==='win32'?'.exe':'');
const manifest=JSON.parse(fs.readFileSync('../node/bin/manifest.json'));
const nodePath=path.resolve('../node/bin',name);
if (!manifest.binaries[name] || createHash('sha256').update(fs.readFileSync(nodePath)).digest('hex')!==manifest.binaries[name].sha256)
  throw new Error('缺少对应平台节点或校验失败，请先构建标准节点');
const key=fs.readFileSync('../app/update/client_key.py','utf8').match(/RELEASE_KEY\s*=\s*['"]([A-Za-z0-9+/=]{44})['"]/)[1];
const current=()=>{
  const {sha256}=JSON.parse(fs.readFileSync('bin/current.json','utf8'));
  if(!hash(sha256))throw Error('无效的核心索引');
  return path.resolve('bin',sha256);
};
const folder=process.env.OBD_CORE_DIR?path.resolve(process.env.OBD_CORE_DIR):current();
const core=JSON.parse(fs.readFileSync(path.join(folder,'manifest.json'),'utf8'));
const dev=core.version.includes('-dev.');
const keys=[key];
if(dev)keys.push(process.env.OBD_DEV_PUBLIC_KEY||fs.readFileSync('bin/development.pub','utf8').trim());
const trust={runtime:Number(fs.readFileSync('RUNTIME_VERSION','utf8')),runtimeHash:runtimeHash(),keys,factory:core.sha256};
inspect(folder,trust);
if(!dev&&(!/^\d+\.\d+\.\d+$/.test(manifest.version)||core.version!==require('../package.json').version)){
  throw Error('发行安装包要求固定正式版节点和匹配的客户端版本');
}
fs.writeFileSync('.generated/trust.json',JSON.stringify(trust));
const config={
  appId:'de.openbear.desktop',productName:'OpenBear Desktop',asar:true,npmRebuild:false,
  directories:{output:'dist/'+target},artifactName:'OBd-${version}-${os}-${arch}.${ext}',
  extraMetadata:{main:'runtime/launch.cjs',version:core.version},
  files:['runtime/*.cjs','.generated/trust.json','package.json'],
  extraResources:[{from:folder,to:'factory',filter:['core.asar','manifest.json','manifest.sig']},
    {from:nodePath,to:'node/openbear-node'+(platform==='win32'?'.exe':'')},
    {from:'pair',to:'pair',filter:[platform==='win32'?'*.ps1':'*.sh']},
    {from:'extension',to:'extension',filter:['**/*','!test/**','!**/*.test.*']}],
  icon:'.generated/icon.png',
  electronLanguages:['en-US','zh-CN','en','zh_CN'],
  win:{target:'nsis'},nsis:{oneClick:false,perMachine:false,allowToChangeInstallationDirectory:true,deleteAppDataOnUninstall:false},
  linux:{category:'Utility',syncDesktopName:true,executableName:'openbear-desktop',maintainer:'OpenBear <desktop@openbear.invalid>'},
  // The Go binary is already signed. Re-signing it breaks the controller's build fingerprint.
  mac:{category:'public.app-category.productivity',hardenedRuntime:true,signIgnore:['/Resources/node/openbear-node$']},
};
if (dev && process.env.OBD_ADHOC==='1' && platform==='darwin')config.mac.identity='-';
if(!dev && platform==='darwin')config.forceCodeSigning=true;
// Linux package managers otherwise sort ~beta below the already installed ~dev.
if(platform==='linux'&&core.version.includes('-beta.')){
  const fpm=['--version',core.version.replace('-beta.','~pre.beta.')];
  config.deb={fpm};config.rpm={fpm};
}
build({targets:systems[platform].createTarget(formats.length?formats:defaults[platform],Arch[arch]),publish:'never',config})
  .then(files=>console.log(files.join('\n'))).catch(err=>{console.error(err.message);process.exitCode=1});
