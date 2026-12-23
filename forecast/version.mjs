// 代码版本号：用来回答"这条预测是哪版逻辑算出来的"。
// 成绩变好变坏必须先分清是模型变强了，还是这一版用了不同的口径/门槛。
// 取 git 短 hash；工作区有未提交改动就加 -dirty 后缀（提醒：这类数据不可复现）。
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function git(args) {
  return execFileSync('git', args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).toString().trim();
}

function detect() {
  try {
    const head = git(['rev-parse', '--short', 'HEAD']);
    const dirty = git(['status', '--porcelain']).length > 0;
    return dirty ? `${head}-dirty` : head;
  } catch {
    // 没装 git / 不是仓库（比如被打包成单文件跑）时，退化成启动日期，至少能区分批次
    return `nogit-${new Date().toISOString().slice(0, 10)}`;
  }
}

export const CODE_VER = detect();
export const CODE_VER_AT = new Date().toISOString();