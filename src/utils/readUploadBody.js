// Authenticated upload routes pass the target tenant's limit. Count actual
// bytes even without (or despite) Content-Length; never join a rejected body.
export function readUploadBody(req, { limit, timeoutMs = 30000 }) {
  const tooLarge = { ok: false, error: 'too_large', status: 413 };
  if (Number(req.headers?.['content-length']) > limit) return Promise.resolve(tooLarge);
  return new Promise((resolve) => {
    let parts = [],
      size = 0;
    const finish = (result) => {
      if (!parts) return;
      parts = null;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, error: 'timeout', status: 408 }), timeoutMs);
    timer.unref?.();
    req.on('data', (chunk) => {
      if (!parts) return;
      size += Buffer.byteLength(chunk);
      if (size > limit) return finish(tooLarge);
      parts.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on('end', () => parts && finish({ ok: true, buffer: Buffer.concat(parts, size) }));
    const failed = () => finish({ ok: false, error: 'read_failed', status: 400 });
    req.on('error', failed);
    req.on('aborted', failed);
  });
}
