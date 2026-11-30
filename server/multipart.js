// 零依赖流式 multipart/form-data 解析（用于控制台上传升级包）
// 文件分片直接流式落盘到临时目录，避免大文件整包缓冲进内存导致 OOM；调用方负责清理临时文件。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

/** 从 Content-Disposition 头中取参数：name="xxx" / filename="yyy" */
function dispositionParam(head, key) {
  const re = new RegExp(key + '="([^"]*)"', 'i');
  const m = re.exec(head);
  return m ? m[1] : null;
}

function writeStreamChunk(ws, chunk) {
  if (!chunk.length) return Promise.resolve();
  if (ws.write(chunk)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    ws.once('drain', resolve);
    ws.once('error', reject);
  });
}

function closeStream(ws) {
  return new Promise((resolve, reject) => {
    ws.once('error', reject);
    ws.end(resolve);
  });
}

/**
 * 流式解析 multipart/form-data。
 * @returns {Promise<{fields:Object, files:Array<{name:string, filename:string, path:string, size:number}>}>}
 */
export async function readMultipart(req, limit = 100 * 1024 * 1024) {
  const type = String(req.headers['content-type'] || '');
  const bm = type.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
  if (!bm) throw new Error('缺少 multipart boundary');
  const boundary = (bm[1] || bm[2] || '').trim();

  const delim = Buffer.from('\r\n--' + boundary);
  const headSep = Buffer.from('\r\n\r\n');
  const MAX_FIELD_BYTES = 1024 * 1024;
  const keepTail = delim.length + 4;

  const result = { fields: {}, files: [] };
  // 在最前面补一个 \r\n，统一匹配第一个 --boundary 和后续 \r\n--boundary
  let buf = Buffer.from('\r\n');
  let totalBytes = 0;
  let state = 'preamble'; // preamble | headers | body | done
  let part = null;        // { name, filename, tmpPath, ws, chunks, size }

  const cleanup = () => {
    if (part?.ws) { try { part.ws.destroy(); } catch { /* ignore */ } }
    if (part?.tmpPath) { try { fs.unlinkSync(part.tmpPath); } catch { /* ignore */ } }
    for (const f of result.files) { try { fs.unlinkSync(f.path); } catch { /* ignore */ } }
  };

  const finishPart = async () => {
    if (!part) return;
    if (part.filename) {
      await closeStream(part.ws);
      result.files.push({ name: part.name, filename: part.filename, path: part.tmpPath, size: part.size });
    } else if (part.name) {
      result.fields[part.name] = Buffer.concat(part.chunks).toString('utf8');
    }
    part = null;
  };

  try {
    for await (const chunk of req) {
      totalBytes += chunk.length;
      if (totalBytes > limit) {
        req.destroy();
        throw new Error('上传内容过大');
      }
      if (state === 'done') continue;
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;

      while (state !== 'done') {
        if (state === 'preamble') {
          const idx = buf.indexOf(delim);
          if (idx < 0) {
            if (buf.length > keepTail) buf = buf.subarray(buf.length - keepTail);
            break;
          }
          const after = idx + delim.length;
          if (buf.length < after + 2) break;
          if (buf[after] === 0x2d && buf[after + 1] === 0x2d) { state = 'done'; buf = Buffer.alloc(0); break; }
          if (buf[after] === 0x0d && buf[after + 1] === 0x0a) {
            buf = buf.subarray(after + 2);
            state = 'headers';
          } else {
            state = 'done';
            break;
          }
        } else if (state === 'headers') {
          const headEnd = buf.indexOf(headSep);
          if (headEnd < 0) {
            if (buf.length > 64 * 1024) throw new Error('multipart 头部过大');
            break;
          }
          const head = buf.subarray(0, headEnd).toString('utf8');
          buf = buf.subarray(headEnd + 4);
          const name = dispositionParam(head, 'name');
          const filename = dispositionParam(head, 'filename');
          if (filename) {
            const tmpPath = path.join(os.tmpdir(), `mm-upload-${crypto.randomBytes(6).toString('hex')}`);
            part = { name, filename, tmpPath, ws: fs.createWriteStream(tmpPath), size: 0 };
          } else {
            part = { name, filename: null, chunks: [], size: 0 };
          }
          state = 'body';
        } else if (state === 'body') {
          const idx = buf.indexOf(delim);
          if (idx >= 0) {
            const data = buf.subarray(0, idx);
            if (part.filename) {
              await writeStreamChunk(part.ws, data);
              part.size += data.length;
            } else {
              part.size += data.length;
              if (part.size > MAX_FIELD_BYTES) throw new Error('表单字段过大');
              part.chunks.push(Buffer.from(data));
            }
            await finishPart();
            buf = buf.subarray(idx);
            state = 'preamble';
          } else {
            const safeLen = buf.length - keepTail;
            if (safeLen > 0) {
              const flush = buf.subarray(0, safeLen);
              if (part.filename) {
                await writeStreamChunk(part.ws, flush);
                part.size += flush.length;
              } else {
                part.size += flush.length;
                if (part.size > MAX_FIELD_BYTES) throw new Error('表单字段过大');
                part.chunks.push(Buffer.from(flush));
              }
              buf = buf.subarray(safeLen);
            }
            break;
          }
        }
      }
    }
    if (part) await finishPart();
    return result;
  } catch (e) {
    cleanup();
    throw e;
  }
}
