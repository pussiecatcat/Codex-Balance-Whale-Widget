import nodeFs from 'node:fs';
import path from 'node:path';

export const SUPERVISOR_LOG_MAX_BYTES = 2 * 1024 * 1024;
const MAX_RECORD_BYTES = 16 * 1024;

// This owns only the supervisor's current log and one backup. It deliberately
// preserves message contents: privacy filtering is a separate boundary.
export function createSupervisorLog({
  file, maxBytes = SUPERVISOR_LOG_MAX_BYTES, clock = Date.now,
  fs = nodeFs, stderr = process.stderr,
} = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError('Invalid supervisor log byte budget');
  const backup = file + '.1';

  function boundExisting(target) {
    let size;
    try { size = fs.statSync(target).size; }
    catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
    if (size <= maxBytes) return size;
    // Older versions may already have a large file. Read only its bounded tail,
    // then shrink in place so rotating it cannot retain an oversized backup.
    const descriptor = fs.openSync(target, 'r+');
    try {
      const tail = Buffer.alloc(maxBytes);
      const read = fs.readSync(descriptor, tail, 0, tail.length, size - tail.length);
      fs.ftruncateSync(descriptor, 0);
      fs.writeSync(descriptor, tail, 0, read, 0);
      return read;
    } finally { fs.closeSync(descriptor); }
  }

  function record(message) {
    const bytes = Buffer.from(new Date(clock()).toISOString() + ' ' + String(message) + '\n');
    const limit = Math.min(maxBytes, MAX_RECORD_BYTES);
    if (bytes.length <= limit) return bytes;
    let end = limit - 1;
    // Do not leave an incomplete UTF-8 character at the truncation boundary.
    while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
    return Buffer.concat([bytes.subarray(0, end), Buffer.from('\n')]);
  }

  return message => {
    const bytes = record(message);
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      boundExisting(backup);
      const size = boundExisting(file);
      if (size + bytes.length > maxBytes) fs.renameSync(file, backup);
      fs.appendFileSync(file, bytes);
    } catch {
      // Failed rotation or repair must never fall through to unbounded append.
      // A later log call can recover once the file becomes writable again.
    }
    // launchd already redirects stderr to a separate, unbounded file. Keep
    // interactive echo without duplicating every internal daemon log there.
    if (stderr?.isTTY) { try { stderr.write(bytes); } catch { /* diagnostics must not stop the supervisor */ } }
  };
}
