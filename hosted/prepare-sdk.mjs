import {readFileSync,writeFileSync} from 'node:fs';
const path='/app/node_modules/@actual-app/api/dist/index.js';
const source=readFileSync(path,'utf8');
const marker='app$17.events.on("sync", ({ type }) => {';
if(source.split(marker).length!==2)throw Error('Unsupported SDK schedule hook; fail closed');
// This patch affects only the dedicated hosted image. Opening a cache must not
// auto-post transactions or advance schedules, even inside the disposable cache.
writeFileSync(path,source.replace(marker,marker+'\n\treturn; // hosted read-only: disable schedule mutation service\n'));
console.log('Hosted SDK automatic schedule mutations disabled');
