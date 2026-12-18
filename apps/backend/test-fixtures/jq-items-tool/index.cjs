const { execFile } = require('node:child_process');
module.exports = {
  providerId: 'jq-items',
  createInstance(descriptor) {
    return {
      descriptor,
      status: 'idle',
      async execute(capability, params, context) {
        if (capability !== 'items.count') throw Error('UNKNOWN_CAPABILITY');
        return new Promise((resolve, reject) => {
          const child = execFile(
            'jq',
            ['.items | length'],
            { timeout: 5000, maxBuffer: 8192, signal: context.signal, killSignal: 'SIGKILL' },
            (err, out) => {
              if (err) return reject(err);
              try {
                resolve({ success: true, data: JSON.parse(out) });
              } catch (e) {
                reject(e);
              }
            },
          );
          child.stdin.on('error', reject);
          child.stdin.end(JSON.stringify(params));
        });
      },
    };
  },
};
