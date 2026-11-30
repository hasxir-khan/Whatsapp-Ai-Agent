// No shell, taskkill-by-name, polling a recycled PID, or detached service.
// The controller owns the sole, non-inheritable job handle. Windows closes it
// on process death too, including TerminateProcess and closing the console.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
let api;
function kernel() {
  const k = require('koffi'),
    dll = k.load('kernel32.dll');
  const basic = k.struct({
    processTime: 'int64_t',
    jobTime: 'int64_t',
    flags: 'uint32_t',
    minWorking: 'size_t',
    maxWorking: 'size_t',
    active: 'uint32_t',
    affinity: 'uintptr_t',
    priority: 'uint32_t',
    scheduling: 'uint32_t',
  });
  const limits = k.struct({ basic, io: k.array('uint64_t', 6), memory: k.array('size_t', 4) });
  const info = Buffer.alloc(k.sizeof(limits));
  info.writeUInt32LE(0x2000, k.offsetof(basic, 'flags')); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
  return {
    info,
    create: dll.func('void * __stdcall CreateJobObjectW(void *, void *)'),
    set: dll.func('int __stdcall SetInformationJobObject(void *, int, void *, uint32_t)'),
    open: dll.func('void * __stdcall OpenProcess(uint32_t, int, uint32_t)'),
    assign: dll.func('int __stdcall AssignProcessToJobObject(void *, void *)'),
    close: dll.func('int __stdcall CloseHandle(void *)'),
  };
}
export function windowsJob(pid) {
  const a = (api ||= kernel()),
    job = a.create(null, null);
  if (!job) throw Error('job_unavailable');
  try {
    if (!a.set(job, 9, a.info, a.info.length)) throw Error('job_configuration');
    const proc = a.open(0x0101, 0, pid); // PROCESS_SET_QUOTA | PROCESS_TERMINATE
    if (!proc) throw Error('job_process');
    try {
      if (!a.assign(job, proc)) throw Error('job_assignment');
    } finally {
      a.close(proc);
    }
  } catch (e) {
    a.close(job);
    throw e;
  }
  let closed = false;
  return () => {
    if (!closed) {
      closed = true;
      a.close(job);
    }
  };
}
