const { spawn } = require('node:child_process');
module.exports = {
  providerId: 'jq-items',
  createInstance(descriptor) {
    const runs = [];
    return {
      descriptor,
      runs,
      status: 'idle',
      async execute(capability, params, { signal, reportProgress }) {
        const scalar = capability === 'items.json';
        if (!scalar && capability !== 'items.count') throw Error('UNKNOWN_CAPABILITY');
        signal?.throwIfAborted();
        return new Promise((resolve) => {
          // A fixed filter only. The test can leave stdin open to observe a live child.
          const filter = scalar
            ? '{count:length,note:(if . == "large" then "x"*65536 else "" end)}'
            : '.items | length';
          const child = spawn('jq', ['-c', filter], { shell: false });
          const run = { signal, pid: child.pid, closed: false };
          runs.push(run);
          if (params.text === 'hold') reportProgress?.(23, 100);
          let error,
            bytes = 0;
          const chunks = [];
          function stop(code) {
            error ??= code;
            child.kill('SIGKILL');
          }
          const abort = () => stop('CANCELLED');
          const timer = setTimeout(() => stop('TOOL_TIMEOUT'), 5000);
          signal?.addEventListener('abort', abort, { once: true });
          child.on('error', () => {
            error ??= 'EXECUTION_ERROR';
          });
          child.stdin.on('error', () => stop('INVALID_INPUT'));
          child.stderr.resume();
          child.stdout.on('data', (chunk) => {
            bytes += chunk.length;
            if (bytes > 64 * 1024) stop('OUTPUT_LIMIT');
            else chunks.push(chunk);
          });
          child.once('close', (code, exitSignal) => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
            run.closed = true;
            run.exitSignal = exitSignal;
            if (!error && code === 0) {
              try {
                return resolve({ success: true, data: JSON.parse(Buffer.concat(chunks).toString()) });
              } catch {
                error = 'INVALID_INPUT';
              }
            }
            resolve({ success: false, error: { code: error ?? 'INVALID_INPUT', message: 'Fixture failed' } });
          });
          if (!scalar || params.text !== 'hold')
            child.stdin.end(scalar ? params.text : JSON.stringify(params));
        });
      },
    };
  },
};
