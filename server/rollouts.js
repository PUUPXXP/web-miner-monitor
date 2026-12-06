// Advance durable waves only after the active devices report the target and stay healthy.
export function advanceRollouts(db, t = Date.now()) {
  const sql = db.db;
  const batches = sql.prepare("SELECT DISTINCT batch FROM rollout_members WHERE state='active'").all();
  for (const { batch } of batches) db.tx(() => {
    const rows = sql.prepare(`SELECT m.*,j.status,j.kind,j.target_id,j.to_version,j.done_at,
      r.last_seen,r.online,r.agent_version,r.miner_versions,r.system_versions,r.miner_state,c.status AS command_status
      FROM rollout_members m JOIN update_jobs j ON j.id=m.job_id
      LEFT JOIN rigs r ON r.id=m.rig_id LEFT JOIN commands c ON c.id=m.command_id
      WHERE m.batch=? AND m.state='active'`).all(batch);
    let reason;
    let ready = true;
    for (const r of rows) {
      if (['error','timeout'].includes(r.status) || ['error','timeout'].includes(r.command_status) ||
          t-r.released_at > 900000+r.observe_ms) { reason = '任务失败或等待回报超时 · ' + r.rig_id; break; }
      let version;
      if (r.kind === 'agent') version = r.agent_version;
      if (r.kind === 'miner') version = JSON.parse(r.miner_versions || '{}')[r.target_id];
      if (r.kind === 'system') version = JSON.parse(r.system_versions || '{}')[r.target_id];
      const target = r.to_version.replace(/^builtin-/, '');
      const healthy = r.status === 'ok' && r.online && r.last_seen >= r.done_at && t-r.last_seen < 45000
        && version === target
        && (!r.expected_running || r.miner_state === 'running');
      if (!healthy && r.healthy_since) { reason = '观察期间设备状态异常 · ' + r.rig_id; break; }
      if (healthy && !r.healthy_since) sql.prepare('UPDATE rollout_members SET healthy_since=? WHERE job_id=?').run(t,r.job_id);
      if (!healthy || t-(r.healthy_since || t) < r.observe_ms) ready = false;
    }
    if (reason) {
      sql.prepare("UPDATE update_jobs SET message=? WHERE id IN (SELECT job_id FROM rollout_members WHERE batch=? AND state='held')").run(reason,batch);
      sql.prepare("UPDATE rollout_members SET state='paused' WHERE batch=? AND state IN ('active','held')").run(batch);
    } else if (ready) {
      sql.prepare("UPDATE rollout_members SET state='verified' WHERE batch=? AND state='active'").run(batch);
      const next = sql.prepare("SELECT MIN(wave) AS wave FROM rollout_members WHERE batch=? AND state='held'").get(batch).wave;
      if (next == null) return;
      sql.prepare("UPDATE commands SET status='pending' WHERE id IN (SELECT command_id FROM rollout_members WHERE batch=? AND wave=?)").run(batch,next);
      sql.prepare("UPDATE update_jobs SET status='pending', message='' WHERE id IN (SELECT job_id FROM rollout_members WHERE batch=? AND wave=?)").run(batch,next);
      sql.prepare("UPDATE rollout_members SET state='active', released_at=? WHERE batch=? AND wave=?").run(t,batch,next);
    }
  });
}

export function resumeRollout(db,batch,t=Date.now()) {
  const sql=db.db;
  const members=sql.prepare(`SELECT m.*,j.status,j.kind,j.target_id,j.from_version,j.to_version,c.type,c.payload,c.status AS cmd_status FROM rollout_members m
    JOIN update_jobs j ON j.id=m.job_id LEFT JOIN commands c ON c.id=m.command_id
    WHERE m.batch=? AND m.state='paused'`).all(batch);
  if (!members.length) throw new Error('此批次没有暂停');
  let retried=0;
  for (const r of members) {
    if (!r.released_at) {
      sql.prepare("UPDATE rollout_members SET state='held' WHERE job_id=?").run(r.job_id);
      continue;
    }
    let cmdId=r.command_id;
    let jobId=r.job_id;
    if (r.status==='error' || ['error','timeout'].includes(r.cmd_status)) {
      if (!r.payload || !db.rigById(r.rig_id)) throw new Error('无法重试已删除的目标矿机');
      sql.prepare("UPDATE commands SET status='timeout' WHERE id=? AND status IN ('pending','sent')").run(cmdId);
      jobId=db.addUpdateJob({rigId:r.rig_id,kind:r.kind,targetId:r.target_id,fromVersion:r.from_version,toVersion:r.to_version});
      const payload = {...JSON.parse(r.payload),jobId};
      sql.prepare('INSERT INTO job_artifacts VALUES(?,?)').run(jobId,payload.sha256);
      cmdId=db.addCommand(r.rig_id,r.type,payload);
      retried++;
    }
    sql.prepare("UPDATE rollout_members SET state='active',job_id=?,command_id=?,released_at=?,healthy_since=NULL WHERE job_id=?").run(jobId,cmdId,t,r.job_id);
  }
  db.addEvent({category:'system',message:`恢复升级批次 ${batch}，重试 ${retried} 台`});
  return {retried};
}
