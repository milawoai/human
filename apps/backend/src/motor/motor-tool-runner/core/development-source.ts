import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

export interface DevelopmentSource {
  root: string;
  dev: string;
  ino: string;
  entry: string;
  id: string;
  name: string;
  digest: string;
  declarationDigest?: string; // Absent on registrations written before split digests.
  registration: string;
}

export function sourceIdentity(root: string, id: string, name: string, entry: string) {
  const stat = fs.statSync(root, { bigint: true });
  const hash = createHash('sha256');
  let declarationDigest = '';
  for (const file of [path.join(root, 'package.json'), path.join(root, 'config', id + '.json'), entry]) {
    if (file === entry) declarationDigest = hash.copy().digest('hex');
    const real = fs.realpathSync(file);
    if (!real.startsWith(root + path.sep)) throw Error('PATH_ESCAPE');
    const info = fs.statSync(real);
    if (!info.isFile() || info.size > 16 * 1024 * 1024) throw Error('INVALID_FILE');
    hash.update(JSON.stringify([real, info.size])).update(fs.readFileSync(real));
  }
  return { root, dev: String(stat.dev), ino: String(stat.ino), entry: path.relative(root, entry),
    id, name, declarationDigest, digest: hash.digest('hex') };
}
