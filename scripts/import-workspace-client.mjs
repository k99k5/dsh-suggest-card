import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { withChildSessionPreference } from './workspace-child-sessions.mjs';

const checkout = process.argv[2];
if (!checkout) throw new Error('Pass the path to the built DeepSeek Harness source checkout');

const pkgDir = resolve(checkout, 'packages/client/ui-workspace');
const pkg = JSON.parse(readFileSync(resolve(pkgDir, 'package.json'), 'utf8'));
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
// 补丁只对应这一份上游源码，不能用插件支持的宿主范围代替。
const upstreamVersion = '0.2.2-rc.5';
if (pkg.name !== '@deepseek-ai/dsh-client-ui-workspace' || pkg.version !== upstreamVersion) {
  throw new Error(`Expected ${upstreamVersion} ui-workspace, got ${pkg.name}@${pkg.version}`);
}

// 保留上游工厂及其静态平台依赖，仅改模块入口。
const entry = readFileSync(resolve(pkgDir, 'lib/client.js'), 'utf8').trimStart();
const prefix = 'window.__ModuleLoader__.load({id:`@deepseek-ai/dsh-client-ui-workspace`,factory:require=>{';
const end = entry.lastIndexOf('}});');
if (!entry.startsWith(prefix) || end <= prefix.length || !/^\s*(?:\/\/# sourceMappingURL=client\.js\.map)?\s*$/.test(entry.slice(end + 4))) {
  throw new Error('The upstream module factory wrapper has changed');
}
const license = readFileSync(resolve(checkout, 'LICENSE'), 'utf8').trim();
const header = `/* @license\n${license}\n\nGenerated from the version-matched DSH workspace browser. See vendor/README.md.\n*/\n`;
// DSH removes styles by module owner during hot replacement. Both the
// style key and the tag owner must match the new module, not upstream.
const styleKey = /`@deepseek-ai\/dsh-client-ui-workspace\/(WorkspaceBrowser|Rows|WorkspacePicker)\.module\.css`/g;
const styleOwner = 'tag.dataset.plugin=`@deepseek-ai/dsh-client-ui-workspace`';
const body = entry.slice(prefix.length, end);
if (!body.includes('subagentDepth') || !body.includes('data-session-indent') || !body.includes('data-task-child') || !body.includes('sessions.children')) {
  throw new Error('The built workspace browser does not contain the subagent row change');
}
if ([...body.matchAll(styleKey)].length !== 3 || body.split(styleOwner).length !== 4) {
  throw new Error('The upstream workspace stylesheet registrations have changed');
}
const ownedBody = body
  .replace(styleKey, (_match, file) => `\`${manifest.name}/${file}.module.css\``)
  .replaceAll(styleOwner, `tag.dataset.plugin=\`${manifest.name}\``);
const source = `${header}export function createWorkspaceClient(require, useChildSessions) {${withChildSessionPreference(ownedBody)}}\n`;
writeFileSync(new URL('../vendor/ui-workspace.generated.js', import.meta.url), source);
