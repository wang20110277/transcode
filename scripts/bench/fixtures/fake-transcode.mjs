// scripts/bench/fixtures/fake-transcode.mjs
// 用法:node fake-transcode.mjs run <prompt> --format json --mode auto ...
// 行为:把 cwd 下 src/add.ts 改成可变参数版(即"修复"),打印合法 run json。
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
if (argv[0] !== 'run') { console.error('fake: 只支持 run'); process.exit(2); }
writeFileSync(path.join(process.cwd(), 'src', 'add.ts'),
  'export const sum = (...ns: number[]): number => ns.reduce((a, b) => a + b, 0);\n');
console.log(JSON.stringify({
  exitCode: 0, stopReason: 'end_turn', reply: '已扩展为可变参数。', permissionBlocked: false,
  sessionId: 'fake-session', model: 'fake/model', mode: 'auto', cwd: process.cwd(),
  home: process.env.HOME, // F4 探针:回显 agent 进程实际拿到的 HOME
  usage: { input: 1234, output: 567, cacheRead: 0, unknownCalls: 0 }, toolCalls: [],
}));
