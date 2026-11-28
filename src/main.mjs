// 接续服务启动入口：热线与网页入口共用同一个 HTTP 服务实例。
// 用法：node src/main.mjs [data/records.json]，可用 PORT 调整监听端口。

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { startApp } from './server.mjs';
import { CallbackService, Clock } from './service.mjs';

const dataPath = process.argv[2]
  ? resolve(process.argv[2])
  : new URL('../data/records.json', import.meta.url);
const records = JSON.parse(await readFile(dataPath, 'utf8'));
const service = new CallbackService({ records, clock: new Clock() });
const port = Number(process.env.PORT ?? 8080);
const { url } = await startApp(service, { port });

console.log(`热线/网页共用接续服务已就绪 ${url}`);
console.log(`已载入票据 ${service.tickets.length} 张、承诺 ${service.promises.length} 条`);
