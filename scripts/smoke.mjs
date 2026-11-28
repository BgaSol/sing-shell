import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {createHash} from 'node:crypto';

const executable = path.resolve(process.argv[2] ?? `src-tauri/target/release/sing-shell${process.platform === 'win32' ? '.exe' : ''}`);
const ownedDirectory=!process.env.SING_SHELL_TEST_DATA;
const directory = process.env.SING_SHELL_TEST_DATA ?? await fs.mkdtemp(path.join(os.tmpdir(), 'sing-shell-smoke-'));
let completed = false;
const runningCore=process.env.SING_SHELL_RUNNING_CORE;
const installInput=process.env.SING_SHELL_INSTALL_INPUT?JSON.parse(await fs.readFile(process.env.SING_SHELL_INSTALL_INPUT,'utf8')):null;
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function waitFile(name){const deadline=Date.now()+60_000;for(;;){try{return JSON.parse(await fs.readFile(path.join(directory,name),'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}assert.ok(Date.now()<deadline,`timeout waiting for ${name}`);await delay(50);}}
async function roundtrip(port){
  const echo=net.createServer(socket=>socket.pipe(socket));await new Promise(resolve=>echo.listen(0,'127.0.0.1',resolve));
  const socket=net.connect(port,'127.0.0.1');socket.setTimeout(5000,()=>socket.destroy(new Error('SOCKS timeout')));
  const chunks=[];let failure;socket.on('data',data=>chunks.push(data));socket.on('error',e=>{failure=e;});
  async function read(size){const deadline=Date.now()+5000;while(chunks.reduce((n,b)=>n+b.length,0)<size){if(failure)throw failure;assert.ok(Date.now()<deadline,'SOCKS response timeout');await delay(10);}const all=Buffer.concat(chunks);chunks.length=0;if(all.length>size)chunks.push(all.subarray(size));return all.subarray(0,size);}
  try{
    await new Promise((resolve,reject)=>{socket.once('connect',resolve);socket.once('error',reject);});
    socket.write(Buffer.from([5,1,0]));assert.deepEqual(await read(2),Buffer.from([5,0]));
    const dest=echo.address().port;socket.write(Buffer.from([5,1,0,1,127,0,0,1,dest>>8,dest&255]));const head=await read(4);assert.equal(head[1],0);await read(head[3]===1?6:18);
    socket.write('sing-shell-hidden');assert.equal((await read(17)).toString(),'sing-shell-hidden');
  }finally{socket.destroy();echo.close();}
}
try {
  for(const name of ['smoke-result.json','smoke-hidden.json','smoke-continue','smoke-error.json','login-registration.json',...(process.env.EXPECTED_VERSION?[`smoke-result-${process.env.EXPECTED_VERSION}.json`]:[]),...(installInput?[`smoke-result-${installInput.version}.json`]:[])])await fs.rm(path.join(directory,name),{force:true});
  let port,hiddenPid;
  if(runningCore){
    const listener=net.createServer();await new Promise(resolve=>listener.listen(0,'127.0.0.1',resolve));port=listener.address().port;await new Promise(resolve=>listener.close(resolve));
    const config=path.join(directory,'running core.json');await fs.writeFile(config,JSON.stringify({inbounds:[{type:'socks',listen:'127.0.0.1',listen_port:port}],outbounds:[{type:'direct'}]}));
    await fs.writeFile(path.join(directory,'settings.json'),JSON.stringify({schemaVersion:5,nodesRevision:0,routingRevision:0,rulePreferences:[],profile:{mode:'externalConfig',nodes:[],selectedNode:null,routing:{defaultExit:'proxy',policies:[]}},coreRevision:0,preferencesRevision:0,coreSource:{mode:'external',path:runningCore},managed:{active:null,previous:null,trial:null,blocked:null},configPath:config,pendingConfigPath:null,updatePreferences:{automatic:false,automaticCore:false,network:{revision:0,fallbackEnabled:false,disabledBuiltins:[],customMirrors:[]}},startup:{restoreCoreOnLaunch:true,resumeCore:true,lastConnection:null},desktop:{backgroundNoticeShown:true}}));
  }
  if(installInput){
    const cache=path.join(directory,'updates/app');await fs.mkdir(cache,{recursive:true});const bytes=await fs.readFile(installInput.package);await fs.writeFile(path.join(cache,'package.bin'),bytes);
    const candidate={component:'app',version:installInput.version,target:process.env.EXPECTED_RUST_TARGET,url:'https://example.invalid/isolated-signed-candidate',signature:installInput.signature,sha256:createHash('sha256').update(bytes).digest('hex'),size:bytes.length,notes:'isolated production lifecycle acceptance',releaseUrl:'https://example.invalid/isolated',assetName:'',assetId:0,tag:'v'+installInput.version};
    await fs.writeFile(path.join(cache,'prepared.json'),JSON.stringify({schema_version:1,candidate,from_version:process.env.EXPECTED_VERSION,engine_hash:null}));
  }
  const args=['--smoke-test','--test-data-dir',directory,...(runningCore?['--restore-test','--login-start']:[]),...(installInput?['--install-test']:[])];
  const child = spawn(executable, args, { stdio: 'inherit', windowsHide: true });
  const timer = setTimeout(() => { child.kill(); }, 90_000);
  try {
    const exited=new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', (code, signal) => code === 0 ? resolve() : reject(new Error(`smoke exited: ${code ?? signal}`)));
    });
    if(runningCore){
      const hidden=await waitFile('smoke-hidden.json');hiddenPid=hidden.pid;assert.ok(hidden.hidden||hidden.fallback);assert.ok(hidden.pid);
      await roundtrip(port);
      const second=spawn(executable,['--smoke-test','--test-data-dir',directory],{windowsHide:true,stdio:'inherit'});
      await new Promise((resolve,reject)=>{second.on('error',reject);second.on('exit',code=>code===0?resolve():reject(Error(`second instance ${code}`)));});
      await roundtrip(port);
      await fs.writeFile(path.join(directory,'smoke-continue'),'continue');
    }
    await exited;
    if(installInput){const next=await waitFile(`smoke-result-${installInput.version}.json`);assert.equal(next.version,installInput.version);assert.ok(next.restoredPid);assert.notEqual(next.restoredPid,hiddenPid);assert.equal(next.loginSource,false);assert.equal(next.settings.startup.restoreCoreOnLaunch,true);assert.equal(next.settings.startup.resumeCore,true);assert.equal(next.installThroughLifecycle,false);}
  } finally { clearTimeout(timer); }
  const report = JSON.parse(await fs.readFile(path.join(directory,installInput?`smoke-result-${process.env.EXPECTED_VERSION}.json`:'smoke-result.json'), 'utf8'));
  assert.equal(report.completed, true);
  if(installInput)assert.equal(report.installThroughLifecycle,true);
  assert.equal(report.frontendReady, true);
  const [major,minor]=report.version.split('.').map(Number);
  if(process.platform==='win32' && !report.trayAvailable && (major>0 || minor>=9)) {
    assert.equal(process.env.GITHUB_ACTIONS,'true',report.desktopError);
    assert.equal(process.arch,'arm64',report.desktopError);
    const capability=JSON.parse(await fs.readFile(process.env.SING_SHELL_NATIVE_TRAY_REPORT,'utf8'));
    assert.equal(capability.target,report.target);
    assert.equal(capability.available,false);
    assert.equal(capability.registrationResult,0);
    assert.equal(capability.registrationErrorCode,-2147467259);
    assert.equal(capability.updateResult,0);
    assert.equal(capability.updateErrorCode,-2147467259);
    assert.equal(report.backgroundFallback,true);
    report.nativeTrayProbe=capability;
  }
  if((report.trayAvailable || process.platform==='win32') && (major>0 || minor>=9)) {
    assert.equal(report.trayMenu?.nodes,2000);
    for(const key of ['selectionUpdated','renameUpdated','modeUpdated']) assert.equal(report.trayMenu[key],true);
  }
  assert.equal(report.closeRequestIntercepted, true);
  if(runningCore){assert.equal(report.restoredPid,hiddenPid);assert.equal(report.reactivated,true);assert.equal(report.restartArgsNormalized,true);assert.equal(report.settings.startup.resumeCore,true);const deadline=Date.now()+25_000;for(;;){const listener=net.createServer();try{await new Promise((resolve,reject)=>{listener.once('error',reject);listener.listen(port,'127.0.0.1',resolve);});await new Promise(resolve=>listener.close(resolve));break;}catch(e){if(e.code!=='EADDRINUSE')throw e;assert.ok(Date.now()<deadline,'core port did not release after native exit');await delay(50);}}}
  if(!process.env.EXPECTED_LEGACY) assert.equal(report.settings.schemaVersion,Number(process.env.EXPECTED_SCHEMA??6));
  if(!process.env.EXPECTED_LEGACY){assert.equal(report.draftRetained,true);assert.equal(report.loginIO,true);if(process.platform!=='linux')assert.ok(report.trayAvailable||report.backgroundFallback);}
  if(process.env.EXPECTED_VERSION) assert.equal(report.version,process.env.EXPECTED_VERSION);
  if(process.env.EXPECTED_RUST_TARGET) assert.equal(report.target,process.env.EXPECTED_RUST_TARGET);
  if(process.env.EXPECTED_INCOMPATIBLE)assert.ok(report.storageError);
  if(process.env.EXPECTED_CONFIG) assert.equal(report.settings.configPath,process.env.EXPECTED_CONFIG);
  if(process.env.SING_SHELL_SMOKE_REPORT)await fs.appendFile(process.env.SING_SHELL_SMOKE_REPORT,JSON.stringify(report)+'\n');
  console.log(JSON.stringify(report));
  completed = true;
} catch(error) {
  console.error('Smoke files:',await fs.readdir(directory));
  try{console.error('Native smoke error:',await fs.readFile(path.join(directory,'smoke-error.json'),'utf8'));}catch{}
  try {const saved=JSON.parse(await fs.readFile(path.join(directory,'settings.json'),'utf8'));console.error('Smoke checkpoints:',{desktop:saved.desktop,startup:saved.startup});}catch{}
  throw error;
} finally {
  if (completed && ownedDirectory) {
    assert.ok(directory.startsWith(path.join(os.tmpdir(), 'sing-shell-smoke-')));
    await fs.rm(directory, { recursive: true, force: true });
  }
  else if(!completed) console.error(`Smoke diagnostics: ${directory}`);
}
