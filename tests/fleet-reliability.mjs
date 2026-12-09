// Run with node --test tests/fleet-reliability.mjs. No hardware or external network needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { openDb } from '../server/db.js';
import { createApi } from '../server/api.js';
import { Collector } from '../server/collector.js';
import { History } from '../server/history.js';
import { Auth } from '../server/auth.js';
import { EventBus } from '../server/events.js';
import { advanceRollouts } from '../server/rollouts.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
test('系统盘重复配置保留设备身份、目标服务器及独立控制台密码', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'usb-test-'));
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  const etc=path.join(tmp,'etc');
  fs.mkdirSync(etc);
  const script=path.join(root,'os/live-build/custom/overlay/includes.chroot/opt/mineros/tools/configure.mjs');
  const conf=path.join(tmp,'rig.conf');
  fs.writeFileSync(conf,'\uFEFFSERVER_URL=http://10.0.0.1:8787\r\nRIG_NAME=矿机 "A"\r\n');
  const configure=()=>execFileSync(process.execPath,[script,tmp,etc]);
  configure();
  const cfg=()=>JSON.parse(fs.readFileSync(path.join(etc,'agent.json')));
  const original=cfg();
  assert.equal(original.name,'矿机 "A"');
  assert.equal(original.allowRun,false);
  const password=fs.readFileSync(path.join(tmp,'console-password.txt'),'utf8');
  configure();
  fs.unlinkSync(conf);
  configure();
  assert.deepEqual(cfg(),original);
  assert.equal(fs.readFileSync(path.join(etc,'console-password.txt'),'utf8'),password);
});

test('HTTP 接口、分批升级、配置快照和 CPU 历史',async t=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'fleet-test-'));
  const db=openDb(tmp);
  const bus=new EventBus();
  const collector=new Collector(db,bus);
  const history=new History(db);
  const auth=new Auth(db);
  db.ensureAdmin('admin','local-test-only');
  const isolatedRoot=path.join(tmp,'root');
  fs.mkdirSync(isolatedRoot);
  for (const dir of ['agent','shared']) fs.cpSync(path.join(root,dir),path.join(isolatedRoot,dir),{recursive:true});
  const api=createApi({db,bus,collector,auth,history,appRoot:isolatedRoot,dataDir:tmp});
  const server=http.createServer((req,res)=>api.dispatch(req,res,new URL(req.url,'http://localhost')));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{
    bus.close();
    await new Promise(resolve=>server.close(resolve));
    db.close();
    fs.rmSync(tmp,{recursive:true,force:true});
  });
  const user=auth.login('admin','local-test-only','local');
  async function request(method,url,body,token) {
    const res=await fetch('http://127.0.0.1:'+server.address().port+url,{
      method,headers:{'content-type':'application/json',...(token?{'x-rig-token':token}:{authorization:'Bearer '+user.token})},
      body:body && JSON.stringify(body)
    });
    if (res.headers.get('content-type')==='application/gzip') return Buffer.from(await res.arrayBuffer());
    const out=await res.json();
    assert.ok(res.ok,JSON.stringify(out));
    return out;
  }
  const a=db.createRig({name:'pilot'}), b=db.createRig({name:'rest'});
  const batch={kind:'agent',rigIds:[b.id,a.id],pilotIds:[a.id],requestId:'replay',batchSize:1,observeSec:1};
  const [one,two]=await Promise.all([request('POST','/api/updates/push',batch),request('POST','/api/updates/push',batch)]);
  assert.deepEqual(one,two);
  assert.equal(db.recentCommands().length,2);
  assert.equal(db.claimCommands(b.id).length,0);
  const [pilot]=db.claimCommands(a.id);
  const payload=JSON.parse(pilot.payload);
  const archive=await request('GET',payload.url,null,a.token);
  assert.equal(crypto.createHash('sha256').update(archive).digest('hex'),payload.sha256);
  const target=payload.version.replace(/^builtin-/,'');
  const t0=Date.now();
  db.updateJob(payload.jobId,{status:'error'});
  advanceRollouts(db,t0);
  assert.equal(db.claimCommands(b.id).length,0);
  const retry=await request('POST','/api/updates/batches/replay/resume',{});
  assert.equal(retry.retried,1);
  const [retryCommand]=db.claimCommands(a.id);
  const retriedId=JSON.parse(retryCommand.payload).jobId;
  assert.notEqual(retriedId,payload.jobId);
  db.updateJob(retriedId,{status:'ok',done_at:t0});
  db.updateRig(a.id,{online:1,last_seen:t0,agent_version:'old'});
  advanceRollouts(db,t0+10);
  assert.equal(db.claimCommands(b.id).length,0);
  db.updateRig(a.id,{agent_version:target,last_seen:t0+100});
  advanceRollouts(db,t0+100);
  assert.equal(db.claimCommands(b.id).length,0);
  db.updateRig(a.id,{last_seen:t0+1200});
  advanceRollouts(db,t0+1200);
  assert.equal(db.claimCommands(b.id).length,1);

  const sheet=db.saveFlightSheet({name:'first',coin:'XMR',config:{poolUrl:'pool-one'}});
  db.updateRig(a.id,{flight_sheet_id:sheet.id}); db.updateRig(b.id,{flight_sheet_id:sheet.id});
  const hello=await request('POST','/api/agent/heartbeat',{hello:true},a.token);
  const rev=hello.config.flightSheet.revision;
  await request('POST','/api/agent/heartbeat',{stats:{agent:{applied:{primary:rev}},miner:{hashrate:123},gpus:[]}},a.token);
  const sample=db.db.prepare('SELECT * FROM rig_samples WHERE rig_id=?').get(a.id);
  assert.equal(sample.hashrate,123);
  const from=Math.floor(t0/300000)*300000-300000;
  db.db.prepare('UPDATE rig_samples SET ts=?,fan=0 WHERE rig_id=?').run(from+100,a.id);
  history.rollup();
  const series=history.rigSeries(a.id,{from,to:t0,granularity:300});
  assert.equal(series[0].hashrate,123);assert.equal(series[0].fanMax,0);
  db.saveFlightSheet({id:sheet.id,name:'edited',coin:'XMR',config:{poolUrl:'pool-two'}});
  const restored=await request('POST','/api/rigs/'+a.id+'/rollback-sheet',{slot:'primary',revision:rev});
  assert.notEqual(restored.sheetId,sheet.id);
  assert.equal(collector.configFor(db.rigById(a.id)).flightSheet.config.poolUrl,'pool-one');
  assert.equal(collector.configFor(db.rigById(b.id)).flightSheet.config.poolUrl,'pool-two');
  const timeline=await request('GET','/api/history/rig/'+a.id+'?hours=1');
  assert.ok(timeline.timeline.some(x=>x.message.includes('回退')));
  const data={ids:[a.id,b.id],type:'sync_config',requestId:'sync'};
  assert.deepEqual(await request('POST','/api/fleet/command',data),await request('POST','/api/fleet/command',data));
});

test('CPU 和独显分开归属算力，整机最高温包含 CPU', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-sensors-'));
  const db = openDb(tmp);
  const bus = new EventBus();
  t.after(() => { bus.close(); db.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
  const collector = new Collector(db, bus);
  const rig = db.createRig({ name: 'sensors' });
  const cpu = { minerId: 'xmrig', hashrate: 12000, gpus: [12000] };
  const gpus = [
    { index: 0, name: 'Microsoft Basic Display Adapter', vendor: 'amd' },
    { index: 1, name: 'AMD Radeon 780M', vendor: 'amd' },
    { index: 2, name: 'NVIDIA GeForce RTX 4080', temp: 58, pciBus: '00000000:01:00.0' },
    { index: 3, name: 'AMD Radeon RX 7900 XTX', temp: 65, pciBus: '0000:02:00.0' },
    { index: 4, name: 'NVIDIA A40-4Q' },
  ];
  function report(fields) {
    collector.ingest(rig.id, { system: { cpuTemp: 71 }, miner: cpu, gpus, ...fields });
    return collector.rigWithLive(rig.id);
  }
  const single = report({});
  assert.equal(single.gpu_count, 2);
  assert.deepEqual(single.live.gpus.map(g => g.hashrate), [null, null]);
  assert.equal(single.total_hashrate, 12000);
  assert.equal(single.temp_max, 71);
  const gpu = { minerId: 'peakminer', hashrate: 110, perGpuDetail: [
    { index: 0, pciBus: '02:00.0', hashrate: 60 },
    { index: 1, pciBus: '01:00.0', hashrate: 50 },
  ] };
  for (const slots of [{ miner: cpu, secondaryMiner: gpu }, { miner: gpu, secondaryMiner: cpu }]) {
    const dual = report(slots);
    assert.deepEqual(dual.live.gpus.map(g => g.hashrate), [50, 60]);
    assert.equal(dual.total_hashrate, slots.miner.hashrate);
  }
  assert.equal(report({ gpus: [] }).temp_max, 71);
  assert.equal(report({ gpus: [], system: {} }).temp_max, null);
  assert.equal(report({ gpus: [], system: {} }).gpu_summary, null);
  const { temp } = db.db.prepare('SELECT temp FROM rig_samples WHERE rig_id=?').get(rig.id);
  assert.equal(temp, 71);
});
