# 工作区列表

DSH `0.4.0-rc.1` 起，检测到 `workspaces.environments` 时使用新版工作区组件。运行 `node scripts/import-environment-workspace.mjs <包目录>` 从 MIT 许可的 `@deepseek-ai/dsh-client-ui-workspace@0.4.0-rc.1` 导入客户端及样式，复用下方旧版生成文件的分组算法，再执行 `npm run build`。两个版本的上游代码均保留许可声明。

插件包含基于 DeepSeek Harness `dsh-v0.2.2-rc.5`（`9c2670d3bce5275e0d1610272958121af87787bb`）的 MIT 许可工作区列表实现。插件包通过 DSH 组合机制接管工作区列表，不改写桌面安装文件，也不操作宿主 DOM。上游补丁仍锁定该标签；生成脚本为 DSH `0.3.0-rc.1` 的菜单按钮传入 `size: 'row'`。

[上游源码](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.2.2-rc.5/packages/client/ui-workspace)的改动与回归测试见本目录的 `workspace-subagent-sessions.patch`。安装和运行插件不需要应用这份维护者补丁。生成器使用本插件名登记样式，并接入「启用子会话」设置，切换分组时不重新挂载工作区服务。

维护时，把补丁应用到对应标签的临时检出，执行上游的 `pnpm install --frozen-lockfile` 和 `pnpm run build:artifacts`。回到本仓库后执行 `node scripts/import-workspace-client.mjs <checkout>`，再执行 `npm run build`。包版本或上游模块包装不匹配时，导入脚本会报错退出。
