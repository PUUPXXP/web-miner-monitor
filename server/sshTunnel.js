import net from 'node:net';
import { attachWs } from '../shared/ws.js';

export function createSshTunnels() {
  const available = new Map();
  let endpoint;
  let authenticate;

  return {
    attach(server, auth) {
      authenticate = req => auth.rigFor(req, new URL(req.url, 'http://localhost'));
      endpoint = attachWs(server, {
        path: '/agent/ssh',
        verify(req) {
          return Boolean(req.headers['x-rig-token'] && authenticate(req));
        },
        onConnection(conn, req) {
          const rig = authenticate(req);
          if (!rig?.enabled) return conn.close(1008, 'rig disabled');
          available.get(rig.id)?.close(4000, 'replaced');
          available.set(rig.id, conn);
          conn.on('close', () => {
            if (available.get(rig.id) === conn) available.delete(rig.id);
          });
        },
      });
    },

    close() { endpoint?.close(); },
    ready(id) { return available.get(id)?.open === true; },

    async open(id) {
      const conn = available.get(id);
      if (!conn?.open) return null;
      available.delete(id);
      if (!authenticate(conn.req)?.enabled) {
        conn.close(1008, 'rig disabled or token revoked');
        return null;
      }
      let client;
      const listener = net.createServer(socket => {
        client = socket;
        listener.close();
        client.on('error', close);
        client.on('close', close);
        client.on('data', bytes => {
          if (conn.socket.writableLength > 1024 * 1024 || !conn.sendBinary(bytes)) close();
        });
        conn.on('binary', bytes => {
          if (client.writableLength > 1024 * 1024) close();
          else client.write(bytes);
        });
        if (!conn.send({ type: 'connect' })) close();
      });
      function close() {
        if (listener.listening) listener.close();
        client?.destroy();
        if (conn.open) conn.close();
      }
      conn.once('close', close);
      try {
        await new Promise((resolve, reject) => {
          listener.once('error', reject);
          listener.listen(0, '127.0.0.1', resolve);
        });
        if (!conn.open) throw new Error('矿机 SSH 通道已断开');
        return { port: listener.address().port, close };
      } catch (error) {
        close();
        throw error;
      }
    },
  };
}
