/**
 * 配置文件的修订号与原子写。
 *
 * 写入路径：先写同目录下的唯一临时文件并 fsync，再 rename 覆盖目标；
 * 任何一步失败都删除临时文件并抛出，原文件保持不变，不生成备份文件。
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/** 文件不存在时使用的修订号 */
export const EMPTY_FILE_REVISION = 'empty';

/** 文件内容的 sha256 前 16 位十六进制；用于发现「读取之后磁盘又被改了」。 */
export function fileRevision(filePath: string): string {
  let data: Buffer;
  try {
    data = fs.readFileSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return EMPTY_FILE_REVISION;
    throw error;
  }
  return crypto.createHash('sha256').update(data).digest('hex').slice(0, 16);
}

export function writeFileAtomic(filePath: string, data: string, mode?: number): void {
  const temporary = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`,
  );
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(temporary, 'w', mode);
    fs.writeFileSync(descriptor, data, 'utf-8');
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(temporary, filePath);
  } catch (error) {
    if (descriptor !== undefined) {
      try {
        fs.closeSync(descriptor);
      } catch {
        // 关闭失败时原错误更重要
      }
    }
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      // 临时文件可能尚未创建
    }
    throw error;
  }
  // rename 保留临时文件的权限，但创建时的 mode 会被 umask 收窄，这里再确认一次
  if (mode !== undefined) fs.chmodSync(filePath, mode);
}
