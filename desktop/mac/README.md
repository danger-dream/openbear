# macOS 原生桌面资源

日常在 Linux 或 macOS 运行 `.venv/bin/python scripts/build_node.py`。Go 代码直接编入 `openbear-node`，macOS 14+（Apple 芯片）所需的图形会话资源随节点内置，不需要单独下载、设置版本或安装服务。

改动 `native/` 时，在装有 Xcode Command Line Tools 的 Apple 芯片 Mac 上从仓库根目录运行：

```sh
sh desktop/mac/tests/run.sh
sh desktop/mac/build.sh
```

脚本使用系统 SDK 和 Clang 生成 `node/desktop/mac/assets/display.zip` 和 `source.sha256`。资源和源码一起维护，普通 Go 构建直接复用，不重新签名。

默认使用临时签名，无需证书。要让 macOS 在重新编译后仍能识别同一应用，可设置 `OPENBEAR_MAC_SIGN_IDENTITY` 为 `codesign` 可用的固定签名身份，必要时用 `OPENBEAR_MAC_SIGN_KEYCHAIN` 指定钥匙串路径。签名失败会中止构建。内置助手的应用标识为 `de.openbear.node.display`，与独立版分开。首次使用、改换签名身份或重建临时签名时，系统可能要求重新授权。私钥和钥匙串不属于构建产物。

替换已签名资源前，用 `codesign -d -r-` 取出旧应用的身份条件，再用 `codesign --verify --strict -R='<身份条件>'` 核对新应用；反向也需满足。身份条件不应只匹配应用标识。

系统节点管理 `/Library/Application Support/OpenBear Node/Display/OpenBear Desktop.app` 与图形登录会话助手。主动选择「查看桌面」时，节点在已解锁且缺少权限的 Mac 会话中通知助手显示授权窗口。状态检测和节点安装、更新不会打开窗口。窗口里的「开启」只请求对应权限。录屏列表没有显示应用时，点「重新申请」可再次请求录屏，不会重置辅助功能。没有系统弹窗时，助手可打开相应设置页并在访达中选中当前应用。允许「屏幕与系统音频录制」后可仅查看，控制还需允许「辅助功能」。助手在共享时才采集或编码；右下角显示连接统计，关闭远控页或在本机按 Control + Option + Shift + Esc 停止。
