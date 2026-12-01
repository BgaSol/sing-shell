import assert from 'node:assert/strict';
import {spawnSync,execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {validate,updater,hash} from './package-artifacts.mjs';
import {verifyBinary} from './verify-binary.mjs';
import {verifyPreservedSettings} from './verify-settings.mjs';

const target=process.env.EXPECTED_RUST_TARGET;
assert.equal(target,`${process.arch==='arm64'?'aarch64':'x86_64'}-${{win32:'pc-windows-msvc',linux:'unknown-linux-gnu',darwin:'apple-darwin'}[process.platform]}`);
const input=path.resolve('artifacts/packages',target),candidateInput=path.resolve('artifacts/candidates',target);
const original=validate(input),candidate=validate(candidateInput);
assert.equal(original.target,target);assert.equal(candidate.target,target);assert.equal(original.source,candidate.source);
const version=JSON.parse(fs.readFileSync('src-tauri/tauri.conf.json')).version;
assert.equal(original.version,version);
const parts=version.split('.').map(Number);parts[2]++;assert.equal(candidate.version,parts.join('.'));
const nativeHost={platform:process.platform,arch:process.arch,release:os.release()};
const directory=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'sing-shell-package-')));
const driver=path.resolve(`src-tauri/target/debug/upgrade-fixture${process.platform==='win32'?'.exe':''}`);
const report={version,target,source:original.source,toolSource:process.env.GITHUB_SHA??original.source,run:process.env.PACKAGE_RUN_ID??process.env.GITHUB_RUN_ID??null,verificationRun:process.env.GITHUB_RUN_ID??null,nativeHost,passed:false,packages:original.files,verified:[],skipped:['publisher code signing','macOS notarization','system proxy is outside product scope','interactive UAC/polkit authorization','macOS administrator authorization dialog','suspend and physical network switching','actual desktop logout/login','physical tray visibility and macOS approval UI']};
function run(command,args,env={}){const result=spawnSync(command,args,{stdio:'inherit',windowsHide:true,windowsVerbatimArguments:process.platform==='win32'&&path.basename(command).toLowerCase()==='uninstall.exe',timeout:300_000,env:{...process.env,...env}});if(result.error)throw result.error;if(result.status!==0&&process.platform==='win32'&&path.basename(command).toLowerCase()==='uninstall.exe')report.installerFailure=windowsInstallFacts(path.dirname(command));assert.equal(result.status,0,`${command}: ${result.status}/${result.signal}`);}
function file(role,manifest=original,root=input){const found=manifest.files.filter(f=>f.role===role);assert.equal(found.length,1,`expected one ${role}`);return path.join(root,found[0].name);}
fs.mkdirSync('artifacts/verification',{recursive:true});
const desktopEvidence=path.resolve('artifacts/verification',target+'-desktop.jsonl');
function smoke(executable,label,expected=version,env={}){verifyBinary(executable,target);run(process.execPath,['scripts/smoke.mjs',executable],{APPIMAGE_EXTRACT_AND_RUN:'1',WEBKIT_DISABLE_DMABUF_RENDERER:'1',EXPECTED_VERSION:expected,SING_SHELL_SMOKE_REPORT:desktopEvidence,...env});report.verified.push(label);}
function appimageSmoke(executable,label,expected=version,env={}){run(process.execPath,['scripts/smoke.mjs',executable],{APPIMAGE_EXTRACT_AND_RUN:'1',WEBKIT_DISABLE_DMABUF_RENDERER:'1',EXPECTED_VERSION:expected,...env});report.verified.push(label);}
function driverInput(manifest,root,executable,data,verifyOnly,currentVersion=version){const update=updater(manifest);const name=path.join(directory,`driver-${verifyOnly?'verify':'install'}-${manifest.version}.json`);fs.writeFileSync(name,JSON.stringify({root:data,executable,package:path.join(root,update.name),signature:fs.readFileSync(path.join(root,update.name+'.sig'),'utf8').trim(),current:verifyOnly?'0.0.1':currentVersion,version:manifest.version,verifyOnly}));return name;}
function verifySignature(manifest,root){run(driver,[driverInput(manifest,root,driver,directory,true)]);}
let official,officialArchive;
const networkCores={};
function networkPackage(executable,label){
  report.networkVersions??=[];
  for(const [coreVersion,core] of Object.entries(networkCores)){
    const env={SING_SHELL_NETWORK_PREFLIGHT:'1',SING_SHELL_NETWORK_EXECUTABLE:executable,SING_SHELL_NETWORK_CORE:core,SING_SHELL_ROUTE_PROBE:driver,CORE_VERSION:coreVersion,APPIMAGE_EXTRACT_AND_RUN:'1'};
    if(process.platform==='win32')run(process.execPath,['scripts/network-integration.mjs',target],env);
    else run('sudo',['-E',process.execPath,'scripts/network-integration.mjs',target],env);
    const result=JSON.parse(fs.readFileSync(path.join('artifacts/network-preflight',target,'integration-report.json')));assert.equal(result.passed,true);assert.equal(result.freshProtectedInstall,true);report.networkIntegration=result;report.networkVersions.push(result);report.verified.push(label+' sing-box '+coreVersion);
  }
}
function ruleResources(root){
  const entries=fs.readdirSync(root,{recursive:true,withFileTypes:true});
  const manifests=entries.filter(e=>e.isFile()&&e.name==='manifest.json'&&path.basename(e.parentPath)==='rules');
  assert.equal(manifests.length,1,'bundled rules manifest');
  const rules=manifests[0].parentPath,manifest=JSON.parse(fs.readFileSync(path.join(rules,'manifest.json')));
  assert.equal(manifest.length,5);const files={'cn-domain':'geosite-cn.srs','cn-ip':'geoip-cn.srs',google:'geosite-google.srs',github:'geosite-github.srs',telegram:'geosite-telegram.srs'};
  for(const asset of manifest){assert.ok(files[asset.sourceId]);assert.equal(hash(path.join(rules,files[asset.sourceId])),asset.sha256);assert.ok(fs.existsSync(path.join(rules,'source',asset.sourceId+'.json')));}
  for(const name of ['LICENSE','COPYING','LICENSE-geoip','COPYING-geoip','NOTICE.md'])assert.ok(fs.statSync(path.join(rules,name)).size>100);
  report.verified.push('installed resources include all five pinned SRS sources, editable sources and GPL / CC-BY-SA notices');
}

function upgrade(executable,isImage=false,destination=candidate,destinationRoot=candidateInput,from=version){
  const data=path.join(directory,`upgrade-data-${from}`);fs.mkdirSync(data,{recursive:true});const config=path.join(directory,`preserved config-${from}.json`);fs.writeFileSync(config,'{"outbounds":[{"type":"direct"}]}');
  const old=from==='0.5.4';const savedSettings={schemaVersion:old?4:5,coreRevision:3,preferencesRevision:2,coreSource:{mode:'external',path:official},managed:{active:null,previous:null,trial:null,blocked:null},configPath:config,pendingConfigPath:null,updatePreferences:{automatic:false,automaticCore:false,network:{revision:0,fallbackEnabled:true,disabledBuiltins:[],customMirrors:[]}},profile:{mode:'externalConfig',nodes:[],selectedNode:null,routing:old?{defaultAction:'proxy',customRules:[],siteRules:[]}:{defaultExit:'proxy',policies:[]},...(old?{ruleCommit:'8b8788649349cf73fcd12fc81a5cae580e60360c'}:{})},startup:{restoreCoreOnLaunch:false,resumeCore:false,lastConnection:null},desktop:{backgroundNoticeShown:true},...(old?{profileRevision:7}:{nodesRevision:7,routingRevision:0,rulePreferences:[]})};
  fs.writeFileSync(path.join(data,'settings.json'),JSON.stringify(savedSettings));
  let managedData,managedOriginal;
  if(old || from==='0.6.0'){
    managedData=path.join(directory,`upgrade-managed-${from}`);fs.mkdirSync(managedData);
    const metadata=JSON.parse(fs.readFileSync('src-tauri/resources/core-1.14.4.json'));
    const asset=metadata.assets.find(a=>a.name===path.basename(officialArchive));assert.ok(asset);
    const source={component:'engine',version:'1.14.4',target,url:asset.browser_download_url,signature:'',sha256:asset.digest.slice(7),size:asset.size,notes:metadata.body,releaseUrl:metadata.html_url,assetName:asset.name,assetId:asset.id,tag:metadata.tag_name};
    const program=path.join(managedData,'engines/sing-box/1.14.4',target,path.basename(official));fs.mkdirSync(path.dirname(program),{recursive:true});fs.copyFileSync(official,program);if(process.platform!=='win32')fs.chmodSync(program,0o700);
    const settings=structuredClone(savedSettings);settings.coreSource={mode:'managed'};const reference={version:'1.14.4',target,hash:hash(program),source};settings.managed.active=old?reference:null;
    fs.writeFileSync(path.join(managedData,'settings.json'),JSON.stringify(settings));
    fs.mkdirSync(path.join(managedData,'updates/engine'),{recursive:true});fs.copyFileSync(officialArchive,path.join(managedData,'updates/engine/package.bin'));
    if(!old)fs.writeFileSync(path.join(managedData,'updates/engine/prepared.json'),JSON.stringify({schemaVersion:2,reference,origin:'required',generation:0}));
    fs.writeFileSync(path.join(managedData,'recovery-config.json'),'{"outbounds":[{"type":"direct"}]}');
    (isImage?appimageSmoke:smoke)(executable,'published old version reads its managed core and schema',from,{SING_SHELL_TEST_DATA:managedData,EXPECTED_CONFIG:config,EXPECTED_LEGACY:old?'1':'',EXPECTED_SCHEMA:'5'});
    managedOriginal=fs.readFileSync(path.join(managedData,'settings.json'));
  }
  const env={SING_SHELL_TEST_DATA:data,EXPECTED_CONFIG:config,EXPECTED_LEGACY:old?'1':''};
  (isImage?appimageSmoke:smoke)(executable,'signed previous version starts with its own settings schema',from,{...env,EXPECTED_SCHEMA:from===version?'6':'5'});const originalSettings=fs.readFileSync(path.join(data,'settings.json'));
  run(driver,[driverInput(destination,destinationRoot,executable,data,false,from)],isImage?{APPIMAGE:executable,APPIMAGE_EXTRACT_AND_RUN:'1'}:{});
  if(process.platform==='win32')run('powershell.exe',['-NoProfile','-Command','$deadline=[DateTime]::UtcNow.AddSeconds(120); do { try { $version=[System.Diagnostics.FileVersionInfo]::GetVersionInfo($env:SING_SHELL_UPGRADE_EXECUTABLE).ProductVersion; if($version -eq $env:SING_SHELL_UPGRADE_VERSION){exit 0} } catch {} Start-Sleep -Milliseconds 250 } while([DateTime]::UtcNow -lt $deadline); throw "NSIS did not replace the executable within 120 seconds"'],{SING_SHELL_UPGRADE_EXECUTABLE:executable,SING_SHELL_UPGRADE_VERSION:destination.version});
  let result;const deadline=Date.now()+60_000;do{result=spawnSync(process.execPath,['scripts/smoke.mjs',executable],{encoding:'utf8',windowsHide:true,timeout:35_000,env:{...process.env,...env,EXPECTED_CONFIG:old?'':config,EXPECTED_INCOMPATIBLE:old?'1':'',EXPECTED_VERSION:destination.version,EXPECTED_LEGACY:'',APPIMAGE_EXTRACT_AND_RUN:'1',WEBKIT_DISABLE_DMABUF_RENDERER:'1'}});if(result.status===0)break;Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,500);}while(Date.now()<deadline);
  assert.equal(result.status,0,`upgraded executable did not confirm ${destination.version}: ${result.stdout}\n${result.stderr}`);
  if(old)assert.deepEqual(fs.readFileSync(path.join(data,'settings.json')),originalSettings,'new major version preserves the exact old settings and refuses implicit restoration');else{const saved=JSON.parse(fs.readFileSync(path.join(data,'settings.json')));assert.equal(saved.schemaVersion,6);assert.equal(saved.configPath,config);assert.deepEqual(saved.coreSource,{mode:'external',path:official});}
  assert.equal(fs.readFileSync(config,'utf8'),'{"outbounds":[{"type":"direct"}]}');
  if(managedData){
    (isImage?appimageSmoke:smoke)(executable,'upgraded package preserves managed settings and existing core bytes',destination.version,{SING_SHELL_TEST_DATA:managedData,EXPECTED_INCOMPATIBLE:old?'1':''});
    const preserved=verifyPreservedSettings(managedOriginal,fs.readFileSync(path.join(managedData,'settings.json')));
    (report.settingsCompatibility??=[]).push({from,...preserved});
    (isImage?appimageSmoke:smoke)(executable,'explicit initialization recovers an existing official core, starts and stops it',destination.version,{SING_SHELL_TEST_DATA:managedData,SING_SHELL_CORE_RECOVERY_TEST:'1'});
    const recovery=JSON.parse(fs.readFileSync(path.join(managedData,'core-recovery-result.json')));
    if(old)assert.deepEqual(fs.readFileSync(recovery.backup),managedOriginal);else assert.equal(recovery.backup,null);assert.equal(recovery.programHash,hash(official));assert.equal(recovery.version,'1.14.4');assert.equal(recovery.runningVersion,'1.14.4');assert.ok(recovery.startedPid);assert.equal(recovery.stopped,true);assert.equal(recovery.automaticConnection,false);
    (report.managedRecovery??=[]).push({from,to:destination.version,coreVersion:recovery.version,backupHash:recovery.backupHash,programHash:recovery.programHash,started:true,stopped:true,automaticConnection:false});
  }

  (report.previousUpgrades??=[]).push({from,to:destination.version,signatureVerified:true,actualVersionConfirmed:true,oldSchemaPreserved:old,candidateFiles:destination.files});report.verified.push('official updater installs the signed major version; old schema is preserved and requires explicit initialization');
}
function windowsLogin(action,executable){
  assert.equal(process.env.GITHUB_ACTIONS,'true');
  const code=String.raw`$ErrorActionPreference='Stop';$run='HKCU:\Software\Microsoft\Windows\CurrentVersion\Run';$approved='HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run';$name='com.bgasol.singshell';$expected='"'+$env:SING_SHELL_LOGIN_EXE+'" --login-start';switch($env:SING_SHELL_LOGIN_ACTION){'seed'{New-Item -Path $run -Force|Out-Null;New-Item -Path $approved -Force|Out-Null;New-ItemProperty -Path $run -Name $name -Value $expected -PropertyType String -Force|Out-Null;New-ItemProperty -Path $approved -Name $name -Value ([byte[]](3,0,0,0,0,0,0,0,0,0,0,0)) -PropertyType Binary -Force|Out-Null};'preserved'{if((Get-ItemPropertyValue -Path $run -Name $name) -ne $expected){throw 'Run registration changed during update'};if((Get-ItemPropertyValue -Path $approved -Name $name)[0] -ne 3){throw 'System disabled registration was overwritten'}};'removed'{if(Get-ItemProperty -Path $run -Name $name -ErrorAction SilentlyContinue){throw 'Owned login registration survived uninstall'};Remove-ItemProperty -Path $approved -Name $name -ErrorAction SilentlyContinue};'foreign'{if((Get-ItemPropertyValue -Path $run -Name $name) -ne $expected){throw 'Foreign installation registration changed'};Remove-ItemProperty -Path $run -Name $name;Remove-ItemProperty -Path $approved -Name $name -ErrorAction SilentlyContinue}}`;
  run('powershell.exe',['-NoProfile','-Command',code],{SING_SHELL_LOGIN_ACTION:action,SING_SHELL_LOGIN_EXE:executable});
}
function windowsInstallFacts(directory){
  const script=String.raw`$ErrorActionPreference='Stop';$records=@();foreach($hive in @('CurrentUser','LocalMachine')){foreach($view in @('Registry32','Registry64')){$base=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::$hive,[Microsoft.Win32.RegistryView]::$view);try{foreach($path in @('Software\bgasol\Sing Shell','Software\Microsoft\Windows\CurrentVersion\Uninstall\Sing Shell')){$key=$base.OpenSubKey($path);if($key){try{$records+=@{hive=$hive;view=$view;key=$path;default=$key.GetValue('');installLocation=$key.GetValue('InstallLocation');version=$key.GetValue('DisplayVersion');currentUser=$key.GetValue('CurrentUser');allUsers=$key.GetValue('AllUsers')}}finally{$key.Dispose()}}}}finally{$base.Dispose()}}};$exe=Join-Path $env:SING_SHELL_INSTALL_PROBE_PATH 'sing-shell.exe';@{directory=$env:SING_SHELL_INSTALL_PROBE_PATH;exists=(Test-Path -LiteralPath $exe);binaryVersion=if(Test-Path -LiteralPath $exe){[Diagnostics.FileVersionInfo]::GetVersionInfo($exe).ProductVersion}else{$null};registry=$records}|ConvertTo-Json -Depth 5 -Compress`;
  const result=spawnSync('powershell.exe',['-NoProfile','-Command',script],{encoding:'utf8',windowsHide:true,timeout:15000,env:{...process.env,SING_SHELL_INSTALL_PROBE_PATH:directory}});
  return {status:result.status,stdout:result.stdout,stderr:result.stderr};
}
function windowsInstallation(executable,scope){
  const code=String.raw`$ErrorActionPreference='Stop';$hive=if($env:SING_SHELL_INSTALL_SCOPE -eq '/AllUsers'){'HKLM:'}else{'HKCU:'};$other=if($hive -eq 'HKLM:'){'HKCU:'}else{'HKLM:'};$key='\Software\Microsoft\Windows\CurrentVersion\Uninstall\Sing Shell';$expected=Split-Path -Parent $env:SING_SHELL_LOGIN_EXE;$location=(Get-ItemPropertyValue -LiteralPath ($hive+$key) -Name InstallLocation).Trim('"');if($location -ne $expected){throw 'Installation scope or path changed'};if(Test-Path -LiteralPath ($other+$key)){throw 'Duplicate installation in the other scope'}`;
  run('powershell.exe',['-NoProfile','-Command',code],{SING_SHELL_INSTALL_SCOPE:scope,SING_SHELL_LOGIN_EXE:executable});
}
function windowsInstallerIcons(installer,install){
  const files=[path.resolve('src-tauri/icons/icon.ico'),installer,path.join(install,'sing-shell.exe'),path.join(install,'uninstall.exe')];
  const code=String.raw`$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Drawing
  $icons=foreach($file in ($env:SING_SHELL_ICON_FILES|ConvertFrom-Json)){
    $icon=[System.Drawing.Icon]::ExtractAssociatedIcon($file)
    try{
      $bitmap=$icon.ToBitmap()
      try{
        $stream=New-Object IO.MemoryStream
        try{
          $bitmap.Save($stream,[System.Drawing.Imaging.ImageFormat]::Png)
          $sha=[Security.Cryptography.SHA256]::Create()
          try{$hash=[BitConverter]::ToString($sha.ComputeHash($stream.ToArray())).Replace('-','').ToLowerInvariant()}finally{$sha.Dispose()}
          @{file=$file;width=$bitmap.Width;height=$bitmap.Height;sha256=$hash}
        }finally{$stream.Dispose()}
      }finally{$bitmap.Dispose()}
    }finally{$icon.Dispose()}
  };ConvertTo-Json -InputObject @($icons) -Compress`;
  const icons=JSON.parse(execFileSync('powershell.exe',['-NoProfile','-Command',code],{encoding:'utf8',windowsHide:true,timeout:15_000,env:{...process.env,SING_SHELL_ICON_FILES:JSON.stringify(files)}}));
  assert.equal(icons.length,files.length);
  for(const icon of icons.slice(1))assert.equal(icon.sha256,icons[0].sha256,`embedded application icon differs: ${icon.file}`);
  (report.installerIcons??=[]).push({install,icons});
  report.verified.push('NSIS installer, installed application and uninstaller embed the application icon');
}
function registrationSmoke(executable,isImage=false){
  const data=path.join(directory,'registration-data');fs.mkdirSync(data,{recursive:true});
  const env={SING_SHELL_TEST_DATA:data,SING_SHELL_VERIFY_REGISTRATION:'1',XDG_CONFIG_HOME:path.join(data,'xdg')};
  (isImage?appimageSmoke:smoke)(executable,'native current-user login registration, read-back, system-disabled facts and cleanup',version,env);
}
function appimageRegistrationSmoke(image){
  assert.equal(process.env.GITHUB_ACTIONS,'true');
  const root=fs.mkdtempSync(path.join(os.homedir(),'.sing-shell-ci-')),stable=path.join(root,'Sing Shell.AppImage');
  try{fs.copyFileSync(image,stable);fs.chmodSync(stable,0o755);registrationSmoke(stable,true);}
  finally{assert.equal(path.dirname(root),os.homedir());assert.ok(path.basename(root).startsWith('.sing-shell-ci-'));fs.rmSync(root,{recursive:true,force:true});}
}
function productionUpgrade(executable,isImage=false){
  const update=updater(candidate),info=path.join(directory,'production-install.json');
  fs.writeFileSync(info,JSON.stringify({version:candidate.version,package:path.join(candidateInput,update.name),signature:fs.readFileSync(path.join(candidateInput,update.name+'.sig'),'utf8').trim()}));
  (isImage?appimageSmoke:smoke)(executable,'production lifecycle: login launch, core restoration, preflight, resource cleanup, signed install and restarted core restoration',version,{SING_SHELL_RUNNING_CORE:official,SING_SHELL_INSTALL_INPUT:info});
  report.upgrade={from:version,to:candidate.version,signatureVerified:true,actualVersionConfirmed:true,settingsPreserved:true,productionLifecycle:true,restoredCore:true,loginArgumentConsumed:true,candidateFiles:candidate.files};
}
function publishedUpgrade(previousVersion){
 const root=path.join(directory,'previous-'+previousVersion);fs.mkdirSync(root);
 const current=updater(original),name=current.name.replace(version,previousVersion);
 const release=JSON.parse(execFileSync('gh',['api','repos/BgaSol/sing-shell/releases/tags/v'+previousVersion],{encoding:'utf8'}));
 const files=[];for(const suffix of ['', '.sig']){const asset=release.assets.find(a=>a.name===name+suffix);assert.ok(asset);run('gh',['release','download','v'+previousVersion,'--repo','BgaSol/sing-shell','--pattern',asset.name,'--dir',root]);const p=path.join(root,asset.name);assert.equal(`sha256:${hash(p)}`,asset.digest);files.push({name:asset.name,role:suffix?'signature':current.role,size:fs.statSync(p).size,sha256:hash(p)});}
 const previous={version:previousVersion,target,source:release.target_commitish,files};verifySignature(previous,root);
 const installer=path.join(root,name);
 if(process.platform==='win32'){const installed=path.join(directory,'previous-installed'),executable=path.join(installed,'sing-shell.exe');run(installer,['/S','/CurrentUser',`/D=${installed}`]);try{windowsInstallation(executable,'/CurrentUser');windowsLogin('seed',executable);upgrade(executable,false,original,input,previousVersion);windowsInstallation(executable,'/CurrentUser');windowsLogin('preserved',executable);}finally{run(path.join(installed,'uninstall.exe'),['/S',`_?=${installed}`]);}windowsLogin('removed',executable);}
 else if(process.platform==='linux'){const image=path.join(root,'installed.AppImage');fs.copyFileSync(installer,image);fs.chmodSync(image,0o755);upgrade(image,true,original,input,previousVersion);}
 else{const extracted=path.join(root,'installed');fs.mkdirSync(extracted);run('tar',['-xzf',installer,'-C',extracted]);upgrade(path.join(extracted,'Sing Shell.app/Contents/MacOS/sing-shell'),false,original,input,previousVersion);}
 report.verified.push(`published signed v${previousVersion} upgrades to this release with explicit old-schema refusal and original files preserved`);
}

try{
  verifySignature(original,input);verifySignature(candidate,candidateInput);report.verified.push('baseline and upgrade-candidate Tauri signatures');
  const coreVersion='1.14.4',platform={win32:'windows',linux:'linux',darwin:'darwin'}[process.platform],arch=process.arch==='arm64'?'arm64':'amd64';const upstream=`sing-box-${coreVersion}-${platform}-${arch}`,archive=`${upstream}.${process.platform==='win32'?'zip':'tar.gz'}`;
  const expected={'windows-amd64':'99185d75d314a07dbba4a130c8ad986cbeb629a07927975636b341ca61f991df','windows-arm64':'8cd0a4d0cd8cd480be5731ac31f17038969a42d12add9feb6e031fd43d85bbae','linux-amd64':'699a1b510aa4396b2176d32d1181920399ebf1e267835da6f3b598d0f7c24968','linux-arm64':'436441f76ee2f7fe21b5b2d426d3cb261a480455a704865789ad533e4273ec26','darwin-arm64':'0d8c7f5ed5d587b0f1a5e9772a708ec3bfa4ac4c9329604b01d8d9c2ba406838'}[`${platform}-${arch}`];
  run('gh',['release','download',`v${coreVersion}`,'--repo','SagerNet/sing-box','--pattern',archive,'--dir',directory]);const coreArchive=path.join(directory,archive);officialArchive=coreArchive;assert.equal(hash(coreArchive),expected);run('tar',['-xf',coreArchive,'-C',directory]);official=path.join(directory,upstream,process.platform==='win32'?'sing-box.exe':'sing-box');verifyBinary(official,target);
  run('cargo',['test','--manifest-path','src-tauri/Cargo.toml','--locked','--features','test-fixtures','--test','real_core','--','--ignored'],{SING_SHELL_TEST_CORE:official,SING_SHELL_TEST_ARCHIVE:coreArchive});run('cargo',['test','--manifest-path','src-tauri/Cargo.toml','--locked','--features','test-fixtures','--test','managed_core']);run('cargo',['test','--manifest-path','src-tauri/Cargo.toml','--locked','--features','test-fixtures','--test','profile','--','--include-ignored'],{SING_SHELL_TEST_CORE:official});run('cargo',['test','--manifest-path','src-tauri/Cargo.toml','--locked','--features','test-fixtures','--test','rules','--','--include-ignored'],{SING_SHELL_TEST_CORE:official});run('cargo',['test','--manifest-path','src-tauri/Cargo.toml','--locked','--features','test-fixtures','--test','fakeip','--','--ignored'],{SING_SHELL_TEST_CORE:official});run('cargo',['test','--manifest-path','src-tauri/Cargo.toml','--features','test-fixtures','--locked','--lib','official_bypass_resolver','--','--ignored'],{SING_SHELL_TEST_CORE:official});report.verified.push('official bypass DNS and preparation cleanup');report.verified.push('production Fake-IP DNS, real IPv4 verified TLS, IPv6 node bootstrap and persistent reconnect mapping');report.verified.push('same-source managed core automation, compatibility, cancellation, rollback and crash recovery integration');report.officialCore={version:coreVersion,archive,sha256:expected};report.verified.push('official sing-box SOCKS5 roundtrip, stop, managed preparation, config compatibility and tamper rejection');
  networkCores['1.14.4']=official;
  const material=JSON.parse(Buffer.from(JSON.parse(fs.readFileSync('src-tauri/resources/cores/1.14.5.json')).payload,'base64'));
  const newer='sing-box-1.14.5-'+platform+'-'+arch,newerArchive=newer+'.'+(process.platform==='win32'?'zip':'tar.gz');
  run('gh',['release','download','v1.14.5','--repo','SagerNet/sing-box','--pattern',newerArchive,'--dir',directory]);assert.equal(hash(path.join(directory,newerArchive)),material.platforms[target].archiveSha256);run('tar',['-xf',path.join(directory,newerArchive),'-C',directory]);networkCores['1.14.5']=path.join(directory,newer,process.platform==='win32'?'sing-box.exe':'sing-box');
  run('cargo',['test','--manifest-path','src-tauri/Cargo.toml','--features','test-fixtures','--locked','--lib','first_install_is_offline','--','--ignored'],{SING_SHELL_TEST_CORE:networkCores['1.14.5'],CORE_VERSION:'1.14.5'});
  publishedUpgrade('0.5.4');
  publishedUpgrade('0.6.0');
  if(process.platform==='win32'){
    for(const scope of ['/AllUsers','/CurrentUser']){
      const install=scope==='/AllUsers'?path.join(process.env.ProgramFiles,`Sing Shell CI-${process.pid}`):path.join(directory,'installed');
      assert.ok(!fs.existsSync(install),'isolated installation directory must not already exist');
      const executable=path.join(install,'sing-shell.exe');
      run(file('nsis'),['/S',scope,`/D=${install}`]);
      try{
        windowsInstallation(executable,scope);windowsInstallerIcons(file('nsis'),install);ruleResources(install);
        networkPackage(executable,`actual NSIS ${scope} application: authorized worker, encrypted IPv4/IPv6 TCP/UDP TUN forwarding and network cleanup`);
        registrationSmoke(executable);windowsLogin('seed',executable);
        smoke(executable,`NSIS ${scope} installed executable: native architecture, WebView, IPC and exit`);
        smoke(executable,'running official core survives hide and second-instance activation, then exits and releases its port',version,{SING_SHELL_RUNNING_CORE:official});
        productionUpgrade(executable);windowsInstallation(executable,scope);windowsLogin('preserved',executable);
      }finally{run(path.join(install,'uninstall.exe'),['/S',scope,`_?=${install}`]);}
      windowsLogin('removed',executable);
      report.verified.push(`NSIS ${scope} update preserves scope, path, login registration and Windows disabled state; uninstall removes only owned registration`);
      run(file('nsis'),['/S',scope,`/D=${install}`]);
      (report.installationProbes??=[]).push({stage:'reinstall before foreign-login uninstall',scope,facts:windowsInstallFacts(install)});
      const foreign=path.join(directory,'another installation/sing-shell.exe');windowsLogin('seed',foreign);
      run(path.join(install,'uninstall.exe'),['/S',scope,`_?=${install}`]);windowsLogin('foreign',foreign);
      report.verified.push(`NSIS ${scope} uninstall preserves another installation login registration`);
    }
  }else if(process.platform==='linux'){
    const extracted=path.join(directory,'deb');run('dpkg-deb',['-x',file('deb'),extracted]);ruleResources(extracted);smoke(path.join(extracted,'usr/bin/sing-shell'),'DEB extracted executable: native architecture, WebView, IPC and exit');networkPackage(path.join(extracted,'usr/bin/sing-shell'),'actual DEB executable: authorized worker and encrypted TUN forwarding');
    const image=path.join(directory,'installed.AppImage');fs.copyFileSync(file('appimage'),image);fs.chmodSync(image,0o755);const imageResources=path.join(directory,'image-resources');fs.mkdirSync(imageResources);const unpack=spawnSync(image,['--appimage-extract'],{cwd:imageResources,stdio:'ignore',timeout:60_000});assert.equal(unpack.status,0);ruleResources(path.join(imageResources,'squashfs-root'));networkPackage(image,'actual AppImage executable: authorized worker and encrypted TUN forwarding');appimageRegistrationSmoke(image);appimageSmoke(image,'AppImage extraction, WebView, IPC and exit');appimageSmoke(image,'running official core survives hide and second-instance activation, then releases its port',version,{SING_SHELL_RUNNING_CORE:official});productionUpgrade(image,true);
    const packageName=execFileSync('dpkg-deb',['-f',file('deb'),'Package'],{encoding:'utf8'}).trim();assert.equal(packageName,'sing-shell');run('sudo',['dpkg','-i',file('deb')]);try{registrationSmoke('/usr/bin/sing-shell');smoke('/usr/bin/sing-shell','DEB system installation');run('sudo',['dpkg','-i',file('deb',candidate,candidateInput)]);smoke('/usr/bin/sing-shell','DEB system upgrade',candidate.version);}finally{run('sudo',['dpkg','--remove',packageName]);}
  }else{
    const mount=path.join(directory,'mounted');run('hdiutil',['attach',file('dmg'),'-nobrowse','-readonly','-mountpoint',mount]);const installed=path.join(directory,'installed/Sing Shell.app');try{smoke(path.join(mount,'Sing Shell.app/Contents/MacOS/sing-shell'),'DMG mounted executable: native architecture, WebView, IPC and exit');run('ditto',[path.join(mount,'Sing Shell.app'),installed]);}finally{run('hdiutil',['detach',mount]);}
    const extracted=path.join(directory,'app');fs.mkdirSync(extracted);run('tar',['-xzf',file('app'),'-C',extracted]);smoke(path.join(extracted,'Sing Shell.app/Contents/MacOS/sing-shell'),'app archive executable: native architecture, WebView, IPC and exit');const loginBundle=path.join(os.homedir(),'Applications',`Sing Shell CI-${process.pid}.app`);fs.mkdirSync(path.dirname(loginBundle),{recursive:true});assert.ok(!fs.existsSync(loginBundle));run('ditto',[installed,loginBundle]);try{run('/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister',['-f',loginBundle]);registrationSmoke(path.join(loginBundle,'Contents/MacOS/sing-shell'));}finally{assert.equal(path.dirname(loginBundle),path.join(os.homedir(),'Applications'));assert.equal(path.basename(loginBundle),`Sing Shell CI-${process.pid}.app`);fs.rmSync(loginBundle,{recursive:true,force:true});}
    ruleResources(installed);assert.ok(fs.existsSync(path.join(installed,'Contents/Library/LaunchDaemons/com.bgasol.singshell.network.plist')));networkPackage(path.join(installed,'Contents/MacOS/sing-shell'),'actual macOS app bundle: privileged worker, encrypted IPv4/IPv6 TCP/UDP and TUN cleanup; administrator authorization separately scoped');smoke(path.join(installed,'Contents/MacOS/sing-shell'),'running official core survives hide and second-instance activation, then releases its port',version,{SING_SHELL_RUNNING_CORE:official});productionUpgrade(path.join(installed,'Contents/MacOS/sing-shell'));
  }
  validate(input);validate(candidateInput);report.passed=true;
}catch(error){report.error=String(error.stack??error);throw error;}finally{if(fs.existsSync(desktopEvidence)){report.desktopEvidence=fs.readFileSync(desktopEvidence,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);if(report.desktopEvidence.some(s=>s.loginRegistration?.registered?.state==='blocked'))report.skipped.push('macOS main-app login registration requires system approval; registration read-back and removal verified');if(report.desktopEvidence.some(s=>s.backgroundFallback))report.skipped.push('tray host unavailable: visible foreground fallback verified');if(report.desktopEvidence.some(s=>s.nativeTrayProbe?.available===false))report.skipped.push('Windows ARM64 hosted runner rejects raw Shell_NotifyIconW registration and update with E_FAIL; native menus and foreground fallback verified, taskbar interaction unverified');}fs.mkdirSync('artifacts/verification',{recursive:true});fs.writeFileSync(`artifacts/verification/${target}.json`,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report,null,2));}
