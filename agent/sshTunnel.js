import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

export async function maintainSshTunnel(serverUrl, getToken, log, sshPort = 22) {
  const url = new URL(serverUrl.replace(/\/+$/, '') + '/agent/ssh');
  if (url.protocol !== 'https:' && url.hostname !== '127.0.0.1') {
    log.warn('SSH 通道需要 HTTPS 中控地址');
    return;
  }
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  for (;;) {
    const token = getToken();
    if (token) await session(url, token, sshPort);
    await delay(2000 + Math.random() * 2000);
  }
}

function session(url, token, sshPort) {
  return new Promise(resolve => {
    const ws = new WebSocket(url, { headers: { 'x-rig-token': token } });
    ws.binaryType = 'arraybuffer';
    let ssh;
    const timeout = setTimeout(() => ws.close(), 8000);
    ws.addEventListener('open', () => clearTimeout(timeout));
    ws.addEventListener('error', () => ws.close());
    ws.addEventListener('close', () => {
      clearTimeout(timeout);
      ssh?.destroy();
      resolve();
    });
    ws.addEventListener('message', ({ data }) => {
      if (typeof data === 'string') {
        if (ssh || data !== '{"type":"connect"}') return ws.close();
        ssh = net.connect(sshPort, '127.0.0.1');
        ssh.on('error', () => ws.close());
        ssh.on('close', () => ws.close());
        ssh.on('data', bytes => {
          if (ws.bufferedAmount > 1024 * 1024) ws.close();
          else if (ws.readyState === WebSocket.OPEN) ws.send(bytes);
        });
      } else if (!ssh || ssh.writableLength > 1024 * 1024) ws.close();
      else ssh.write(Buffer.from(data));
    });
  });
}
