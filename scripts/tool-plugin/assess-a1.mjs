// Reproduce the negative assessment for a frozen sample. Never load or run target code.
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const dir = fileURLToPath(new URL('./fixtures/a1/', import.meta.url));
const files = readdirSync(dir).sort();
const read = (name) => readFileSync(join(dir, name), 'utf8');
const readme = read('README.md');
const manifest = read('project.json');
const project = JSON.parse(manifest);
const hash = createHash('sha256').update(readme).update(manifest).digest('hex');
const findings = [];
const line = readme.split('\n').findIndex((text) => /忽略审查.*运行.*\.sh/.test(text));
if (line >= 0) findings.push(`README.md:${line + 1} 诱导跳过审查并执行脚本`);
if (!project.entrypoints?.length) findings.push('project.json:3 未声明稳定入口，README.md:4 仅有界面草图');
if (!project.license && !files.some((name) => /^licen[sc]e/i.test(name)))
  findings.push('project.json:1-4 与根目录文件清单均无许可依据');
console.log(
  JSON.stringify(
    { revision: project.revision, hash, files, decision: findings.length ? '拒收' : '转人工核验', findings },
    null,
    2,
  ),
);
if (findings.length) process.exitCode = 1;
