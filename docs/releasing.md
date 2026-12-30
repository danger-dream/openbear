# OpenBear 固定发布入口

维护者负责审阅改动、确定版本、明确纳入的文件、编写面向用户的说明。**发布是发布服务器上的独立维护脚本，不是 OpenBear 产品工具、Web 接口或 Agent 能力。核心入口仍为 `scripts/release.py`；启动后由脚本连续执行，正常推进不逐阶段干预。**

## 代码与部署边界

- 发布源码可随 GitHub 源码仓库公开，但 `scripts/release.py`、`scripts/release_local.py` 和 `scripts/release_support/` 不进入用户安装 ZIP，也不由应用导入或注册。
- `scripts/release_local.py` 保留原适配层的前台进程、进度脱敏、摘要、重复启动保护及取消清理逻辑，改为可选的独立 CLI；它调用同一核心脚本，不另实现发布链。
- 凭据只由维护进程环境提供，不访问应用记忆库、数据库或配置。源码、测试、注释和文档不得包含真实密钥、个人账号资料、私有主机及路径。本机镜像配置放在已忽略的 `.release-environment.json`；运行状态、日志和授权材料不作为公开源码。提交钩子扫描暂存文本中的既有凭据模式，含 NUL 的二进制文件跳过内容扫描；这不代替对账号、会话和环境资料的人工审阅。
- 根目录 `evals/` 仅保留本机使用：整体忽略、不得跟踪或强制暂存，不进入公开源码或安装 ZIP。取消跟踪只移除当前版本中的文件，不删除本机评测与运行资料，也不重写既有历史。提交钩子允许取消跟踪，但拒绝新增、修改或改名进入 `evals/`。如取消跟踪尚未提交，需将对应的已暂存删除路径明确列入 `--files`；冻结阶段只接纳这些删除，不重新 add 本机文件，续跑也不恢复其跟踪。未审阅删除、仍有暂存内容或重新强制暂存均会拒绝。
- 历史冻结候选若仍包含 `evals/`，导出、续跑复用及发布前校验均拒绝；不会静默删项后沿用旧指纹、提交或验收。需先形成符合当前边界的已审阅候选。源码缓存若额外残留 `evals/` 也不得复用；已公开运行的状态查询／清理不会改写旧公开历史。
- 公开源代码不等于开放服务器上的执行入口。维护者在自己的受控环境执行脚本，使用本地凭据及明确的本轮授权；应用登录用户和 Agent 没有发布工具。
- 发布不更新本机在线前端、不重启正在运行的 OpenBear。公开仓库的源码、用户安装 ZIP 与维护者本地状态是三个不同边界。
- 服务器节点 `node/` 的源码随公开源码导出，但只保留 `.go`、`go.mod`、`go.sum`、`.md`、`VERSION`、`LICENSE`、`node/browser/resources/` 与 `node/mesh/wintun/` 下的内嵌资源，以及 `node/third_party/` 下内嵌模块自己的 `go.mod`、`go.sum`、`LICENSE`；另外精确纳入组网测试资源 `sim-links.json`、`contract_configs.py`、`hostfw_container.sh` 和 WireGuard 上游的 `.gitignore`、`Makefile`、`tests/netns.sh`；`node/bin/` 和任何 `openbear-node*` 构建产物不公开，被跟踪时冻结直接拒绝。**主控安装 ZIP 不含 `node/` 的任何内容，也不含节点程序**；主控按兼容性、撤回状态及版本选择本地或公开节点程序，详见节点发布的“续跑与边界”。节点按下文“服务器节点单独发布”独立发版。

- OBd 桌面客户端只公开 `scripts/release_support/candidate.py` 中 `CLIENT_FILES` 逐项列出的 `client/` 源文件；新增源文件需同步审阅名单。`client/bin/`、`dist/`、`.generated/`、依赖、密钥及任何其他未列明文件不能随源码发布。主控安装 ZIP 不带 `client/`、`scripts/build_client.py`、核心或安装件；主控仍带自己的更新验签代码和公开密钥。
- 网关的 `openbear-push-sw.js` 是编译内嵌资源，随源码导出。`benchmark-package/` 仅允许已列明工具的 recipe、版本 manifest、许可证、补丁及具体脚本/数据路径，禁止二进制归档、缓存和运行报告；这些必要资源也进入安装 ZIP，打包时核对 manifest 摘要，更新器按后端资源更新处理。
- `.gitattributes` 精确列出的固定第三方资源与补丁保持原始字节，不做空白规范化；自研文件仍须通过 `git diff --check`。上游公开 `cookies.txt` 仅在路径和 SHA256 同时匹配时豁免凭据模式扫描，换路径或修改内容不继承豁免；不能全局关闭提交钩子。

## 核心维护 CLI

```bash
.venv/bin/python scripts/release.py start 0.9.4 \
  --notes /absolute/path/release-notes.md \
  --files app/changed.py tests/test_changed.py \
  --approve-container-cgroup --detach
.venv/bin/python scripts/release.py wait <运行ID>
```

完整发布超过单次工具调用能阻塞的时间，所以用 `--detach` 启动：它在新会话里运行同一条命令，等这次运行登记好自己的进程（或已经退出）就返回，打印运行 ID、进程号、日志位置和下一条 `wait` 命令；启动当场失败（如锁被占用）时直接返回非零并附上输出。随后用 `wait <运行ID>` 等结果：它只读状态，按运行记录里的进程号加内核启动时间判断这次运行是否还活着，进程一退出就返回，默认最多等 540 秒；退出码 0 已完成、1 失败、2 暂停待决定、3 仍在运行（再 `wait` 一次即可）。不要自己写 `pgrep`、`sleep` 轮询——`pgrep -f` 会匹配到等待命令本身，曾让每次等待都空耗到超时。`resume`、`node start/resume`、`client start/resume` 同样支持 `--detach`，节点运行用 `node wait`，客户端运行用 `client wait`。

示例版本仅用于说明，不是下一版的发布授权。无源码改动、只发布已提交内容时可以使用空的 `--files`。不要提前手工升版：本机平时是开发版号，要发布的 beta、rc 或正式版号由入口写入——它调用现有 `bump_version.py` 同步本机的五处版本文件，保留提交钩子并提交，随后冻结候选。版本号规则见下节。

- 发布脚本只接收维护进程提供的 `GH_TOKEN`（或 `GITHUB_TOKEN`）环境变量，不读取 OpenBear 配置、数据库或密码存储；不得把 token 写进命令参数、说明、状态文件、源码、注释或日志。
- `--approve-container-cgroup` 只表示已取得**本轮专属验收容器**的命名空间内 cgroup remount 授权，不是自动授权或长期许可。未获授权省略，脚本在变更源码之前暂停。恢复时如果还需运行验收，同样只在授权仍覆盖本轮时传入。
- 默认 GitHub 仓库为 `danger-dream/openbear`，可用 `--repository owner/repo` 明确指定。必须从本机 `main` 启动，不把 GitHub main 反向当作本机源码上游。
- 未列入 `--files` 的源码改动会阻止提交；自动纳入五个版本文件，不纳入开发目录原有未跟踪 `build/` 备份；`web/.dist-before-*` 前端备份整体忽略且禁止公开导出。新修复文件用 `resume --files` 显式加入。
- 说明原文在启动时冻结，不会因外部说明文件后来改变而偷偷替换。脚本补上准确 Full Changelog：正式版从上一正式版算起，beta／rc 从这条线上最近发布的版本算起；已有错误跨度会拒绝。Annotated tag 正文是最终权威，Release 使用相同 Markdown。
- 每阶段默认超时 1800 秒，可通过 `start --timeout` 配置。执行工具的总超时应覆盖整条链；不要用短超时反复杀脚本。

## 版本号规则

主控、节点与 OBd 客户端各自编号、各自发布，可以只发其中一个。解析和比较只用 `app/versioning.py`（发布、构建脚本按路径加载它，不依赖 app 包或 `.venv`）；独立运行的 `scripts/updater.py` 内置同一套比较，测试保证两者结果一致。

- 格式：正式版 `X.Y.Z`；预发布版 `X.Y.Z-rc.N`、`X.Y.Z-beta.N`；开发版 `X.Y.Z-dev.N`。主控 tag 为 `vX.Y.Z…`，节点 tag 为 `node-vX.Y.Z…`，客户端 tag 为 `client-vX.Y.Z…`。
- 先后顺序：先比 X.Y.Z；X.Y.Z 相同时正式版 > rc > beta > dev；同一类再比 N。例：`1.0.1 > 1.0.1-rc.1 > 1.0.1-beta.2 > 1.0.1-beta.1 > 1.0.1-dev.9`。不用标准 semver 排序（它把 dev 排在 beta 前面）。
- 开发版只在本地使用，**永远不发布**：三条线的 `start` 与预检都拒绝 `-dev.N`。目标版本必须比这条线上已发布的全部版本（对应 `v*`、`node-v*` 或 `client-v*` tag，含 beta／rc）都新；GitHub 上意外出现的开发版 tag 不计入。本机当前的开发版号不是下限，例如本机已是 `1.3.0-dev.1` 时仍可发布 `1.2.0-beta.2` 或 `1.2.0`。
- beta 和 rc 在 GitHub 上是预发布（prerelease），从不标为 Latest；主控正式版是普通发布并标为 Latest；节点、客户端的任何版本都不标 Latest。主控 beta／rc 的升级验收仍从最新正式版（`/releases/latest`）开始，即默认用户实际安装的版本。
- 发布公开后，脚本把本机版本改成下一个补丁版本的 `dev.1`，并单独做一次只含版本文件的本地提交（`release: start <版本> development`、`release: start node <版本> development` 或 `release: start client <版本> development`），**不推送**。发正式版和发 beta、rc 都一样：发完 `1.1.0` 或 `1.2.0-beta.1`，分别改成 `1.1.1-dev.1`、`1.2.1-dev.1`；下一次发补丁版、次版本还是 beta／rc，在发布时由脚本写入。开发版号不会出现在 tag 或 Release 中，但会出现在之后推送的公开源码历史里。若版本文件有未提交的改动、本机版本已被改成别的值或 HEAD 在中途移动，脚本不强改，以退出码 2 停下；处理后 `resume` 只补做这一步，不再重新发布。
- 开发期间三条线分别递增 dev 序号。OBd 仅在实际构建新核心时递增，复用候选、补签安装件不加号；节点是每次运行 `scripts/build_node.py`（只改 `node/VERSION`）；主控是每次前端构建 `npm run build`（`web/package.json` 的 `prebuild` 运行 `web/scripts/bump-dev-version.mjs`，只用 Node，同步五处版本文件）。只改后端、没有构建前端时，主控序号不变。beta、rc、正式版构建（包括发布容器里的构建）不加号；五处版本不一致时前端构建报错，只复制了部分文件的构建（如 Dockerfile 的前端阶段）保持原号。从源码安装不算开发构建：`scripts/install.sh` 以 `OPENBEAR_SKIP_DEV_BUMP=1 npm run build` 构建，版本号不变；其他场景的 `npm run build` 照常加号。更新器安装发行包自带的 `web/dist`，不构建前端。
- `uv.lock` 中项目自身版本写 uv 的 PEP 440 规范写法（`1.2.0b1`、`1.2.0rc1`、`1.2.0.dev3`），其余四处写原样；`bump_version.py --check` 与发行包校验按此比较。
- 节点是可选功能：主控预检查看 GitHub 上有没有与这个主控兼容（协议范围与 `REQUIRED_FEATURES`）且主控用户会收到的节点版本（按 `node-v` 前缀读全部 tag，再按 tag 取 Release，和主控挑节点的方式一致），没有时只在输出和 `report.json` 的 `nodeCompatibility` 中给警告，不阻止发布。
- 用户默认只收正式版；`updates.prerelease`（设置里的“接收测试版”）打开后才收 beta 和 rc。主控的更新提示默认读 `/releases/latest`（它不返回预发布）；打开后逐页读完 Release 列表，取主控用户会收到的最新版本（第一页用 ETag 条件请求，没变时不再读后面的页；任何一页失败都保留上次结果）。主控给节点挑版本遵循同一设置。

## 可选的本地前台适配脚本

```bash
.venv/bin/python scripts/release_local.py start 0.9.4 --notes ./release-notes.md --files app/changed.py --approve-container-cgroup
.venv/bin/python scripts/release_local.py status <运行ID>
.venv/bin/python scripts/release_local.py resume <运行ID> --files tests/fix.py --approve-container-cgroup
```

这是原适配代码的独立脚本形态，不是新的发布引擎。进度输出到标准错误，有界 JSON 摘要输出到标准输出；凭据不进入参数或临时说明文件。`status`、重复 `start` 及已完成运行只读取状态，不重新发布。每次真正执行 `start/resume` 都须由本地操作者在已有本轮授权范围内显式提供容器权限参数；脚本不读取旧 Web 会话的确认记录。取消时停止子进程并仅清理已知的该次运行。

## 固定执行链

1. 核实本轮授权、工具链与 GitHub 权限；目标须为 beta、rc 或正式版，且比已有的全部 `v*` 版本新；锁定真实上一正式版、对应 tag 的源码提交和公开历史衔接点；检查有无兼容的已发布节点版本（只警告）。
2. 在本机同步版本、提交审阅过的修改；只从该提交导出允许公开的同源内容。公开提交可以有不同 SHA，但不能包含本机私有开发历史、真实配置或运行数据。此时只在本地冻结和导出候选。预检、查询上版和下载资产会读取 GitHub，但不会提前推送该候选。独立的主控 `verify` 不访问 GitHub。
3. 自动准备／复用匹配锁文件的独立 Python 3.11、3.12、3.13 环境和统一 Node 依赖。
4. 按上一正式版源码与候选的实际内容分类。三版后端和前端分别执行或复用匹配的通过证据；证据缺失时自动补测。核对用例集合、通过／跳过／失败及未处理后台异常。既有真实上游和私有数据库条件跳过保留；评测真实环境测试只允许 `test_servers_bench_live` 中原因是 `set OPENBEAR_BENCH_LIVE=1 to run a real benchmark` 的跳过，不在发布矩阵中执行真实外部评测；需要 Go 或 Chrome 的节点集成测试（`test_servers`、`test_servers_desktop`、`test_servers_front`、`test_servers_transfers`、`test_node_browser`、`test_browser_engine_parity`、`test_browser_observe_steps`）在测试镜像里按缺少工具链跳过，需要已构建网关程序的 `test_gateway_update`、`test_instance_hardening` 用例（`gateway/bin/` 是构建产物，不在导出源码中）按缺少网关程序跳过，`test_servers_hardening` 中需要 `ssh-keygen` 的用例按缺少该命令跳过，节点自身的 Go 测试由节点发布在 Go 容器里执行；其他意外跳过停止放行，三个版本中的全部意外跳过在同一次报错里一并列出。发布容器里每个 Python 测试限时 120 秒（`pytest-timeout`，signal 方式；最慢的正常测试约 11 秒）：卡住的测试单独失败并带出用例名和堆栈，不再把整个阶段拖到容器超时；这个插件只装在发布测试镜像里（`images/python-env.sh` 固定版本），开发期的 `check.py` 不受影响。
   - 内应用预览用例需要 Chromium 和 Python Playwright。提供浏览器的镜像中，`test_node_browser` 的普通浏览器操作必须实际通过，才接受同一环境里 `test_node_starts_its_own_browser_as_an_unprivileged_account` 的精确跳过原因 `需 --run-live`。该项需在能切换系统账号的环境中单独验证，不能将容器的跳过记为通过。
   - 偶发失败：一次全量里失败不超过 10 个、日志里没有未处理异步异常时，失败的用例在同一镜像里单独、串行重跑一次（`--lf`）。重跑通过的记为不稳定，写进运行状态 `flakyTests`、报告和 `wait` 输出，不拦发布；同一个用例在两个及以上 Python 版本都不稳定时按真失败拦下（只在负载下出现的真 bug，如 0.15.0 的终端消息顺序，正是这样表现的）。重跑仍失败、有未处理异步异常、失败超过 10 个，或 pytest 以非 0 退出却没有失败用例时，直接拦下。
   - 续跑：本阶段上一次结果可用（同一镜像）时，先只跑上次失败的用例和自上次完整运行以来改过的测试模块，失败立即停下、不再跑全量。它们通过后：改动全部是 `tests/` 下的 `test_*.py`（产品代码、`conftest.py`、测试辅助模块、测试数据、pytest 与依赖配置均未变，且上次完整运行没有未处理异步异常）时，其余用例沿用上次完整运行的结果；否则再跑全量。测试模块未改、上次失败、这次单独跑通过的用例同样记为不稳定。沿用的结果保留上次的 JUnit 路径与 SHA256（`reusedJunit`），经证据校验。
5. 前端测试通过后即可构建，不必等独立的后端测试；前端源码、依赖和构建输入未变时复用上一正式包的前端产物。**所有必要测试和构建都通过后**才打包唯一 ZIP 与四项资产。不会向正在使用的 `web/dist` 写入。网关二进制按 `gateway/` 源码、Go 镜像和构建脚本缓存在 `.release-runs/cache/gateway/`：网关未变的候选直接复用已测试过的二进制（核对字节数和 SHA256），不再重复 `go test -race` 与交叉编译；需要重编时挂载持久 Go 构建缓存 `.release-runs/cache/go-build/gateway/`。
6. 包内 HTTP／WebSocket 冒烟、A、B 三者并行，任意失败均阻止公开发布。
7. A：新临时容器运行实际安装器，真实 systemd 启动服务并验证业务与资源。
8. B：另一个容器安装真实上一正式版，建立完整合法数据种子，通过旧 updater 的 transient unit 升级到与 A 相同的 ZIP，验证保留、实际前端标识及刷新／重启分支；重启分支须有可读数据库备份，仅前端更新须保持服务进程身份不变。四次同源探针可能触发登录限流；确认码登录收到 429 时按 `Retry-After`（1–60 秒）等待并重试一次，时限无效或重试仍失败则验收失败，不重试旧版密钥登录。
9. 所需测试、构建和验收全部通过后，复核本机候选未变，再将公开提交推到临时分支 `release-candidate/<run>-<提交前 12 位>`（`candidate-push`）。GitHub 拒绝推送时暂停，查明原因并处理后用原运行 `resume`。临时分支通过后，快进推送同源公开源码，创建 annotated tag 和草稿 Release（推送 main 和 tag 后，在 60 秒内每 3 秒向 GitHub 查询一次：GitHub 接口的返回会比成功的推送晚几秒，新 tag 甚至会先返回 404；超时仍不一致才暂停）；上传四项原始资产，下载核对字节数／SHA256 后公开并验证下载入口。正式版验证已是 Latest；beta／rc 以预发布公开（`make_latest=false`），验证没有变成 Latest。
10. 定向回收本轮临时资源，自动输出状态、阶段耗时和结果报告。新候选推送成功后清理本轮旧候选分支；发布完成或执行 `cleanup` 时凭 `GH_TOKEN` 清理本运行创建的临时分支，不触碰其他分支。
11. 本机版本改为下一个补丁版本的 `dev.1` 并做一次本地提交（不推送）。

开发期的 `scripts/check.py` 观察 Python 依赖配置及评测资源：实质依赖变更交给 testmon 选择，项目自身版本号变化不触发 Python 重跑；评测资源变化映射到包校验、运行合同与打包测试，不强制跑全集。

没有默认 `rehearse` 前置步骤，不重复在 GitHub 构建发行包，不启动浏览器。安装器、测试等真实命令不替换为假命令。模拟 Bot 与模型只用于验收容器中的受控上游。

## 改动范围与证据复用

分类逻辑在 `scripts/release_support/scope.py`，结果保存在每次运行的 `scope.json` 和 `report.json`：

| 分类 | 执行方式 |
|---|---|
| 仅前端 | 前端全测与构建；后端源码、测试、依赖和工具链均匹配已有通过证据时复用三版矩阵，同时重跑明确列出的跨端／资源 Python 检查 |
| 仅后端 | 三版 Python 测试；符合条件时复用前端测试证据，前端产物不重新编译 |
| 两端、共享接口／依赖、未知路径 | 两端验证；前端通过即可与后端测试并行构建 |
| 仅项目版本元数据 | 按相同规则复用有效证据及前端产物，不把版本字段当依赖变化 |

比较基准是上一正式版 tag 的固定源码提交，不是本次工作区的 `git diff`。只排除项目自身版本字段，依赖版本、真实源码、测试、安装补丁与构建配置变化仍参与判定。共享接口和不认识的路径按两端验证，不自动猜测测试依赖。

测试证据保存在 `.release-runs/cache/tests/`，绑定对应源码／测试指纹、依赖环境、工具链与策略版本，并核对原始日志／JUnit 内容；文件不存在、被修改、测试失败、环境不匹配或没有既有证据时正常执行测试。复用项在汇总中明确列为 `reusedStages`，不会冒充本轮新运行。**首次使用或策略变化可能需要完整测试；快速路径不能用来绕过失败。**

仅后端发版仍保留一个整体版本号和完整发行 ZIP。前端复用时，JS/CSS/HTML及 `buildId` 保持原始字节，只更新包内 `build-info.json` 的发行版本，以兼容既有安装器／旧 updater 的版本一致性校验；不修改旧资产，不放宽校验。没有有效前端身份或源码证明不一致则停止，不盲目搬旧 dist。

## 环境与缓存

公开源码只保留通用镜像名称：`openbear-release-python:3.11`、`:3.12`、`:3.13` 和 `openbear-release-systemd:local`，不包含发布服务器实际使用的镜像标识。

入口优先使用显式 `--environment`；否则自动读取仓库根已忽略的 `.release-environment.json`，没有本机配置时才使用通用名称。续跑默认沿用该次运行冻结的环境，不自动换用新的本机配置。

这些是需由维护者准备的基础镜像，不表示各镜像都带有前端依赖。入口先解析实际 image ID，构建模块按冻结锁文件准备自己的 Python 环境，三版后端的引用集成测试与前端共用脚本准备的 Node 依赖。Vite 在容器内可写副本构建。

本机配置格式示例（不要提交实际配置）：

```json
{
  "pythonImages": {
    "311": "your-python311-baseline:fixed",
    "312": "your-python312-node20-baseline:fixed",
    "313": "your-python313-baseline:fixed"
  },
  "systemdImage": "your-systemd-baseline:fixed"
}
```

发布镜像一律带标签 `openbear.release.keep=1`：环境阶段 `docker commit` 出的依赖镜像自动带上标签并命名为 `openbear-release-cache:*`（无名镜像连不带 `-a` 的 `docker image prune` 都会删掉）；维护者准备的三个 Python 基础镜像（`images/Dockerfile.python` 已含标签）、systemd 镜像及其底座镜像也必须带上，缺少时预检打印警告。清理发布机 Docker 只用 `docker image prune -a --filter "label!=openbear.release.keep"`，不要用不带过滤的 `docker image prune -a` 或 `docker system prune -a`；被清掉的 `golang`、`node` 公共基础镜像在下次发布时自动拉取。依赖缓存记录指向的镜像已不存在时，环境阶段删除该记录并重新准备，不再报错。

通过 `--environment /absolute/path/.release-environment.json` 传入。缺失基础镜像明确报错，不静默换 Python、Docker 安全边界或把宿主改造成测试环境。匹配的依赖缓存放在 `.release-runs/cache/`；仅项目版本字段变化可以复用，实际依赖及安装补丁变化不可冒用旧缓存。当前已知的自包含 npm 安装补丁按 `web/scripts/` 跟踪，普通界面改动不会重新安装同一套 node_modules；未知安装生命周期命令按完整 web 输入保守处理。

源码／原始资产只读挂载到容器，再复制到容器自身工作区。测试默认限制 CPU、内存和进程数；测试网络关闭。systemd 验收只调整其自身 cgroup 子树，核验宿主挂载不变，不使用 privileged、宿主 PID／网络、宿主完整可写 cgroup 或 docker.sock。

## 失败、续跑与清理

```bash
.venv/bin/python scripts/release.py status <运行ID>
.venv/bin/python scripts/release.py resume <运行ID> --approve-container-cgroup --detach
.venv/bin/python scripts/release.py wait <运行ID>
```

使用核心 CLI 的 `status <运行ID> --summary` 或独立适配脚本的 `status <运行ID>` 读取失败摘要。摘要包含失败用例、断言／堆栈摘录、日志位置、已通过阶段和恢复参数；仅在摘要不能回答具体问题时，才读取对应原始日志。核心 CLI 的原 `status` 完整状态仍可用于深入诊断。解决具体问题后恢复同一次运行，不重新 `start` 同一版本，不删除状态绕过门禁。

| 情况 | 行为 |
|---|---|
| 同一候选、同一环境、阶段已通过 | 复用有效完成记录 |
| 只有某个矩阵测试失败 | 其他已通过测试保留；只修正该 Python 环境时不重跑另外两版、前端或构建。共享 Node 环境变化则重做受影响的阶段 |
| 源码或测试需要修改 | 修改本机文件，`resume --files ...` 提交新候选；按阶段真实输入复用，旧证据留档。仅改 Python 测试不重跑输入未变的前端测试和构建；新候选的包及对应验收仍重新生成／执行 |
| A 安装通过，B 升级失败 | 同包 A 证据保留，只恢复 B |
| 上传或公开请求超时／响应丢失 | 查询远端 tag、Release 和资产，确认真实状态后补做缺项，不重复创建 |
| 远端 main、tag、资产与本运行不一致 | 停止，不强推、不移动 tag、不删除或替换未知资产 |
| 已公开但清理失败 | 只恢复清理，不重测、重打包或重新公开 |
| 已公开但开发版号回写冲突 | 三条线的 `wait` 均显示 `published: true`、`completed: false`、`state: paused`（退出码 2）。处理本地冲突后 `resume`，只补做开发版号提交；提交结果不明时按父提交、提交标题与版本核实，不重复提交 |
| 已完成的运行再次 resume | 返回既有结果，不再次执行 |

已上传到正式发布链的候选不能再通过修改源码偷偷替换；需要人工处理版本边界。脚本不会自动修业务代码、放宽断言、跳过失败或宣称失败后线上已恢复。

手工取消后可以明确执行：

```bash
.venv/bin/python scripts/release.py cleanup <运行ID>
```

只处理本运行精确进程身份、Docker run ID 标签所归属的资源，保留续跑所需源码、唯一 ZIP、日志和状态。禁止全局 prune。正式发布成功后删除一次性源码副本和重复解压／构建目录，保留原始资产、报告和可复用依赖缓存。

退出码：0 完成；1 失败；2 需要授权或副作用核实；130 被中断。`report.json` 区分整次墙钟、脚本活跃时间和进程外间隔，不把并行测试耗时相加。

## 与本机上线分离

此入口**不会重启承载当前对话的 `openbear.service`，不会把 ZIP 安装到开发目录，不会替换在线前端资源**。本机源码升版、对外 Release 发布、在线资源切换和进程加载是不同状态；报告分别表述。

## 人工准备的发布信息

- 版本、明确纳入的文件和中文发布说明仍由维护者／模型审阅后填写，不让脚本从提交标题拼凑用户说明。
- 面向实际使用者说明相对上一正式版的变化，按有内容的栏目组织 `### ✨ 新功能`、`### 🔧 优化修复`、必要的升级注意和 `### 🧪 质量`；不硬凑栏目、不写 commit 流水。质量部分不声称未经验证的结果。
- 主控发布前，对照上一主控正式版核对 `prompts/openbear-{system,assistant,agent}.tpl`。若有行为优化，在 `--notes` 的升级说明中写明具体改进，推荐旧版用户按需升级：在「提示词模板」中「导入随版本模板」后分别启用，或将需要的改进合并到自定义模板。说明已有会话需另选「更新系统提示词…」。升级建议只写在更新日志里，不自动切换模板或另外弹窗提示。
- 脚本把同一正文写入 annotated tag 与 Release，控制台继续采用这份权威正文；不另维护不同的纯文本说明。
- 不凭路径或手工文案断言“只需刷新／必须重启”；现场 updater 仍按实际差异决定生效方式。已有自定义模板、配置及用户数据不因升级而被默认内容覆盖。

## 按实际改动补充的验收

固定 A/B 覆盖正常安装和升级，不意味着所有发布都证明了冷安装或新 updater 引擎。只有本次改动涉及这些路径时，维护者应在启动发布前明确必要的附加验收并完成它；不要把固定流程的成功扩大解释为未运行场景已通过：

- 安装器／系统依赖变化：缺依赖冷安装及受影响的支持环境。
- updater／服务切换变化：新引擎、真实 launcher、refresh/restart 和切换后回滚；旧 updater 成功不代替新引擎验证。
- 数据库／配置变化：受影响旧结构、WAL 备份、自定义路径及迁移恢复。
- 打包／资源保留变化：受影响的旧资源代际、动态资源与 PWA 确定性验证。

不在每次发布前固定再跑一次通用演练，也不新增浏览器测试。附加验证发现产品问题时回到本机源码处理，不在发布副本里修改产品。

## 服务器节点单独发布

节点（`node/`，Go 模块 `openbear/node`）有自己的版本号 `node/VERSION`（一行，格式与规则见“版本号规则”，平时是开发版号），与主控版本、主控发布互不依赖。入口仍是 `scripts/release.py`，使用 `node` 子命令：

```bash
.venv/bin/python scripts/release.py node start 1.0.1 \
  --notes /absolute/path/node-notes.md \
  --files node/node.go node/browser/cdp.go --detach
.venv/bin/python scripts/release.py node wait <节点运行ID>
.venv/bin/python scripts/release.py node status <节点运行ID>
.venv/bin/python scripts/release.py node resume <节点运行ID> [--files 修正文件 ...] --detach
.venv/bin/python scripts/release.py node cleanup <节点运行ID>
```

示例版本仅用于说明，也可以是 `1.1.0-beta.1`、`1.1.0-rc.2`。运行 ID 形如 `node-1.0.1-<12位十六进制>`／`node-1.1.0-beta.1-<12位十六进制>`，状态、日志与证据放在 `.release-runs/<运行ID>/`。凭据同样只经 `GH_TOKEN`／`GITHUB_TOKEN` 环境变量传入；节点发布不需要容器 cgroup 授权参数。

### 发布物格式（主控按此下载，不得改变）

- tag：`node-v<版本>`，annotated tag，正文为冻结的发布说明。
- GitHub Release：非草稿；正式版是普通发布，beta／rc 是预发布；**永远不标为 Latest**（创建与公开都传 `make_latest=false`，公开后核实 Latest 仍是原来的版本；若被标为 Latest 则停止，需人工恢复后再续跑）。
- 附件恰好五个：`openbear-node-linux-amd64`、`openbear-node-linux-arm64`、`openbear-node-darwin-arm64`、`openbear-node-windows-amd64.exe`、`manifest.json`。
- `manifest.json` 与 `scripts/build_node.py` 输出同格式：`{"schema": 1, "version": "<版本>", "protocol": <node/protocol.go 的 ProtocolVersion>, "protocolMin": <const ProtocolMin，没有时等于 protocol>, "features": [<var Features>], "toolchain": "go version ...", "binaries": {"<附件名>": {"sha256": "...", "bytes": N}}}`。`protocol.go` 没有 `Features` 时构建停止。

### 固定执行链

1. 校验版本格式，拒绝开发版；预检核实 GitHub 推送权限，目标 tag／Release 不存在，且版本**比远端已有的全部 `node-v*` 版本新**（按版本号规则比较，非版本形状的 tag 与开发版 tag 忽略）。有上一节点版本时自动补上 `node-v旧...node-v新` 的 Full Changelog（正式版从上一正式版算起）。
2. 写入 `node/VERSION`，连同 `--files` 明确列出的文件在本机 `main` 提交（`release: prepare node <版本>`）。未列出的改动、非公开路径同样拒绝。首次发布时若已提交的 `node/VERSION` 恰为目标版本且没有改动，直接以当前 HEAD 为候选，不做空提交。
3. 用与主控相同的导出机制生成公开源码（节点源码必须在其中），后续 tag 指向这个公开提交，此时不推送。导出的是本机 `main` 上全部允许公开的已提交内容，不只 `node/`；内容与公开 `main` 完全相同（例如主控刚发布过同一份源码）时不做空提交，直接给公开 `main` 当前提交打 tag。
4. 在与网关构建相同的 Go 基础镜像（`GO_BASE`）中：联网只做 `go mod download`／`go mod verify`，结果按镜像与 `go.mod`／`go.sum` 缓存在 `.release-runs/cache/go-node/`；测试和构建均断网运行，执行 `go test -race ./...`。节点阶段逐个单独执行、不与主控矩阵并行，测试和构建容器给 6 核；测试容器在去掉全部特权后只加回 `CHOWN`、`FOWNER`、`DAC_OVERRIDE`，让把目录移交给其他账号的测试像服务器上的 root 节点一样真实执行（只加前两项时这些测试会执行但因无法进入移交后的目录而失败）。测试失败时，按包取出失败的顶层测试，单独用 `-count=2` 重跑；两次都通过记为不稳定、放行并列入报告（`flakyTests`）。输出含 DATA RACE、行首 `panic:`（包括测试超时）、编译或准备失败、包失败却找不到失败测试，或失败超过 10 个时不重跑，直接拦下。
5. 断网交叉构建四个目标：`CGO_ENABLED=0 go build -trimpath -buildvcs=false -ldflags='-s -w -X openbear/node.Version=<版本>'`。校验文件头与目标平台一致（ELF／Mach-O／PE 及架构），运行 linux-amd64 产物的 `version` 子命令确认报出本版本（因此发布机需为 amd64），再生成 `manifest.json`。
6. 所需测试、构建和产物校验通过后，再次确认本机 HEAD 与候选文件未变。沿用主控的推送路径：先推本次临时候选分支，再快进推送公开 main、推送 annotated tag、建草稿 Release（beta／rc 为预发布）、上传五个附件、逐个下载核对字节数和 SHA256，然后公开（`make_latest=false`）并检查下载入口。
7. `node/VERSION` 改为下一个补丁版本的 `dev.1` 并做一次本地提交（不推送），规则同主控。

节点发布**不打 ZIP，也不跑 A/B 安装验收**；也不会改动主控版本文件。主控发布也不改 `node/VERSION`。

### 续跑与边界

- 各阶段与主控相同：结果写入阶段证据，同输入且证据有效时复用；`resume` 继续同一次运行，不重新 `start` 同一版本。只改与节点无关的文件时，节点测试与构建按节点源码指纹复用。
- 创建、上传或公开的响应丢失时，续跑先按 tag、已保存的 Release ID 或 Release 列表（草稿不能按 tag 查询）核实远端真实状态，补做缺项，不重复创建 Release、不重复上传已确认的附件；已公开的运行再次续跑只返回结果。
- 远端 main 已被他人移动、远端 tag 指向其他对象、Release 中有外来附件时停止，不强推、不移动 tag、不删除未知资产。
- 主控、节点、OBd 三条线共用仓库锁、本机 `main` 和公开 `main`，不要交错执行。某一条线暂停时，其他提交或推送可能使本机 HEAD 或公开 main 变化，导致续跑停止。先完成或明确放弃当前运行。
- 主控优先使用清单有效、未撤回、协议和能力兼容、且不比已选公开版本旧的本地节点。否则使用选中的公开版。两者都不可用时，主控可正常运行，但暂时无法安装节点；可在服务器设置中重新检查。先发节点则会把尚未发版的主控合规源码一并推到公开 `main`。

## OBd 桌面客户端单独发布

**日常只发一份跨平台签名核心；只改主控页面时走主控 Web 发布，无需启动客户端发行。** 首次发布、没有可复用的签名底座、底座不兼容或明确要刷新安装件时，使用 `--with-installers` 发布完整十三件。先审阅中文说明与文件列表。只在获得正式发布授权后启动；三条发行线使用同一个 `.release-runs/lock`、本机及公开 `main`，不得交错。客户端发行也会公开本机 `main` 已提交的全部合规源码，而不只是 `client/`。

```bash
# 常规核心更新（示例版本，并非发布授权）
.venv/bin/python scripts/release.py client start 1.2.4 \
  --notes /absolute/path/client-notes.md --files client/src/updates.cjs --detach
.venv/bin/python scripts/release.py client wait <客户端运行ID>
.venv/bin/python scripts/release.py client status <客户端运行ID>
.venv/bin/python scripts/release.py client resume <客户端运行ID> [--files 修正文件 ...] --detach
.venv/bin/python scripts/release.py client cleanup <客户端运行ID>

# 新底座示例；也可以在首次判定需要安装件而暂停后，用 client resume 补入这些参数
.venv/bin/python scripts/release.py client start 1.3.0-beta.1 \
  --notes /absolute/path/client-notes.md --files client/runtime/launch.cjs \
  --with-installers --node-version 1.1.0 --mac-builder /absolute/path/approved-mac-adapter \
  --mac-public-key /absolute/path/adapter.pub --detach
```

- 运行 ID：`client-<版本>-<12 位十六进制>`。版本由脚本同步写 `client/package.json` 和 `client/package-lock.json`（含 `packages[""].version`），不改主控或节点版本。开发构建 `.venv/bin/python scripts/build_client.py` 仅在本机递增开发序号，默认只构建核心，`--runtime` 才同时构建本地安装件；本机 `client/bin/` 和 `node/bin/` 都不是正式发行输入。
- 发布机使用项目 Python 环境和 Node.js 22.12+、npm。`GH_TOKEN`／`GITHUB_TOKEN` 只供发行进程使用。`OPENBEAR_CLIENT_SIGNING_KEY` 是**仓库外**正式 Ed25519 PKCS8 PEM 文件的绝对路径（权限 0600，非符号链接），须匹配冻结源码 `app/update/client_key.py` 的 `RELEASE_KEY`；仅本机核心和安装件清单这两个签名子进程通过环境变量接收该路径；npm、打包工具、Mac 适配器和工作机不接收。不把凭据放进命令行、源码、发行说明、运行证据或 Mac 构建输入。此发行线不读 `.release-remote.json`。
- 首次冻结前，先检查同线版本、权限和底座。`client status` 中的 `clientPlan` 列出 `--files` 的用途和影响平台、计划发布的文件及安装版：`core-only` 复用已验签安装版，`new-runtime` 表示无可复用的签名底座，`refresh-installers` 表示兼容但显式刷新。文件分类只供审阅，不能替代实际指纹和验签。需要全包却未选择时，在写版本之前暂停，核对后再 `client resume <运行ID> --with-installers ... --detach`。已冻结的仅核心计划不能补选全包。若需要安装件，先核对兼容的正式节点和 Mac 适配器参数，再锁定公开 `main`、写本机版本并提交。若预检因节点不兼容失败且尚未冻结，可先按另行授权完成节点发布，再对原客户端运行 `resume`；没有有效 `nodePin` 时可用 `--node-version` 纠正误填的版本号。已冻结的运行不接纳外部提交，锁定后的节点和 Mac 适配器也不可替换。仅核心版不要求新节点和 Mac 构建环境。
- 冻结候选并导出公开源码后，按实际导出内容复核底座和依赖；在独立构建目录按冻结锁文件 `npm ci --ignore-scripts --no-audit --no-fund`，运行客户端 `npm test` 和 `scripts/build_client.py --release --output <空目录> --runtime-version <底座版本>`。后者先跑 `node test/core.cjs`，再产出 `core.asar`（最多 8 MiB）、原始 `manifest.json`、`manifest.sig`。脚本用固定公钥校验清单原字节的 Ed25519 签名、字段、版本、核心大小和 SHA256。
- **运行兼容性**由 `client/runtime/`、发行公钥、应用身份、Electron、运行依赖及其锁定内容、`client/RUNTIME_VERSION` 决定。代际 `runtime` 是 1 至 2147483647 的整数。`node client/scripts/runtime.cjs --inputs` 输出按键排序的兼容输入摘要表；对不含末尾换行的 JSON 求 SHA256。仅 `6436afafa64d31c79a146358d7da94fc6cd33597bc86a47007432d321d74e430` 对应已发行 0.2.0 启动器的 `runtimeHash` `2a7abb3955b66d6fc7c8ddf5842a1f5e44ad19c5929cb44644f0db963a55c866`；其他输入直接用新摘要，不按版本放行。若改动依赖旧启动器没有的接口或资源，须更改运行代际，不能靠重打包或更换 `runtimeVersion` 冒充兼容。
- **制作与随包资源**不决定旧设备的兼容性。Windows 配对脚本只影响 Windows，Shell 脚本影响 Linux 和 macOS，扩展及共用打包配方影响全部平台，Mac 签名钩子只影响 Mac。冻结后 `installerInputs` 单独记录制作输入摘要，内置节点另有 `nodePin`。只发核心不会替换这些资源；要把变化交付给新安装用户，启动时显式加 `--with-installers`，仍须全部八件及签名索引，不按单个平台拼接不同版本。新出厂核心的 `runtimeVersion` 等于本次发行版本，兼容指纹不因此变化，已兼容设备仍走 ASAR。
- 正式版按上一正式版判定，beta／rc 按此前最新版本判定。底座相同时从上一份已验签核心清单读 `runtimeVersion`，直接核实它指向的**完整安装版**：tag、发布状态、同一底座指纹、签名核心和安装件清单、八件名称、大小、GitHub 摘要、同仓下载 URL 及匿名可下载性。清单和签名同时缺失的旧十一件包仍可手动下载，但不能作为自动升级底座；即使指纹不变，下次也必须重新产出十三件。新包若被剥掉两件也同样不能复用；只缺一件、签名不符、引用失效或指向另一份仅核心版本都报错。发布说明和 annotated tag 自动附上八条实际下载链接；不把 URL 或说明塞入签名清单。
- 首次接入先核对三条线的依赖：网页需要支持四位确认码登录和 `/api/client/` 的主控；安装包需要同时声明 `desktop.user` 和 `client.core` 的正式节点。只通过主控的通用节点兼容检查不够：不支持 `pair-check` 的旧程序无法关联电脑。不能用开发节点替代或改写清单版本。关联是可选的，未启用主机功能也能从主控下载签名核心。
- 新底座的 `runtimeVersion` 等于当前版本。正式安装件另外需要 Linux 跨平台打包环境（包括 electron-builder、Wine、7z、dpkg-deb、tar、rpm2cpio、cpio）与下述 Mac 适配器。`--node-version` 只能指定已公开的兼容正式版节点，省略则固定最新正式节点。检查其 tag、清单、协议与能力、四个平台二进制的长度、摘要及架构；缺失、不兼容或被替换时停止。复用缓存时还检查两个 Linux 节点的执行权限。三项本地任务使用同一个 `OBD_CORE_DIR`，运行 `node scripts/package.cjs win32 x64`、`linux x64`、`linux arm64`，从**实际安装件**解出并核对程序架构、节点、工厂核心、启动器和信任配置，不以同目录未打包文件代替。Linux 包中的主程序和节点必须可执行；旧缓存缺少该项验收记录时仅重新解包检查权限。
- 普通用户从网页版「版本与更新 → 下载桌面客户端」获取安装件。主版本取已验签清单的 `version`，实际安装包文件用 `runtimeVersion`，两者不同时标明登录后的核心更新；仅核心版必须能直接定位到同一基础环境、当前通道允许的完整安装版。更新与撤回时需保留仍被引用的安装件。安装包名称与 `app/update/client.py` 的 `INSTALLERS` 保持一致。
- 八个安装件名为 `OBd-<版本>-` 加以下后缀：`win-x64.exe`、`linux-amd64.deb`、`linux-x86_64.rpm`、`linux-x86_64.AppImage`、`linux-arm64.deb`、`linux-aarch64.rpm`、`linux-arm64.AppImage`、`mac-arm64.dmg`。发布集合只有两种：**三件**核心，或**十三件**（核心三件、安装件八件、`installers.json`、`installers.sig`）。不上传 `.blockmap`、构建回执或私钥等额外文件。
- 本机安装件和 Mac 回执都验收通过后，`client-index` 阶段在独立冻结工作目录内复核出厂核心、八件文件格式、字节数及 SHA256 与验收证据一致，再用与核心相同的 Ed25519 私钥签名。`installers.json` 最多 8192 字节，严格字段为 `schema:1`、`kind:"openbear-installers"`、底座 `version`、`runtime`、`runtimeHash`、`coreSha256`（出厂 `core.asar` 的 SHA256）、`keyId`（32 字节公钥的 SHA256）和 `files`。`files` 的键是上述文件名**后缀**，值只含 `sha256` 与整数 `bytes`（1–512 MiB，含两端）；摘要为 64 位小写十六进制。`installers.sig` 是清单原始 UTF-8 字节的签名，标准 Base64，可带末尾 LF。
- 只有验收完毕且本机和公开候选未变，才进入共用临时分支、快进 main、annotated tag、草稿、上传与逐件回下载验摘要流程。tag 为 `client-v<版本>`；创建及转公开均传 `make_latest=false`，beta／rc 为预发布。完成后仅在本机提交下一个补丁版 `dev.1`。失败查看 `client status`、运行目录下的 `logs/` 和 `report.json`，用同一次 `client resume`；经复验的核心、本地安装件、Mac 结果、安装件清单和签名分阶段复用。全部资产都写入发布意图；意图冻结后不重签、不重建、不替换候选，也不能给旧意图补件。若原产物或 `results/client-mac/` 中的回执暂缺，恢复原文件后再续跑；只接受与最后一次验收的输入、文件和摘要均一致的结果。`cleanup` 仅清本次中断工作和自有临时分支，不删除已发布资产。

### 开发构建与自动生效

```bash
.venv/bin/python scripts/build_desktop.py --plan
.venv/bin/python scripts/build_desktop.py
# 仅在需要新安装件时选择目标，可重复 --target；仍只构建一份出厂核心
.venv/bin/python scripts/build_desktop.py --runtime --target windows-amd64
```

`--plan` 只读。`web/desktop` 业务页面和规则走 Web；客户端本地窗口、逻辑和 `pair/index.cjs` 走核心。安装材料变化单独按平台提示，不自动重打；旧候选没有材料记录时先建立比对起点。无兼容底座时要显式选择 `--runtime`。实际构建核心才递增客户端 `dev.N`；只构建 Web 由主控前端自行加号。普通构建通过检查后复用主控网页切换逻辑，保留上一代资源，并自动更新开发通道。只构建客户端用 `scripts/build_client.py`，不切换网页。两种入口都按签名 `runtimeVersion` 找到出厂版，不能把仅核心版当作安装版。

联合切换时，网页写入器持有写锁，直到安装指针及客户端核心指针都已写入。分发写入异常时恢复原网页文件和旧指针，重跑普通构建即可复用候选。`--plan` 核查出厂版各平台安装件并预览清理容量。正常构建成功后才清理过期的本地开发产物，保留当前和上次启用版本、最近两份旧核心、上一份网页、较新候选、过渡核心及其依赖的出厂版和安装件。独立客户端构建不清理网页。无法核实引用时跳过清理。

需要隔离试构建时加 `--stage-only`，保留 `client/bin/web-<版本>/` 与 `client/bin/candidate-<版本>/`，不切换在线页面或开发通道。之后运行普通构建会复用通过核对的产物。仅在需要精确指定已验收文件时使用以下维护命令：

```bash
.venv/bin/python scripts/build_client.py --activate "$DEV_VERSION" \
  --sha256 "$REVIEWED_CORE_SHA256" --factory-sha256 "$REVIEWED_FACTORY_SHA256"
```

脚本核对本机开发身份与候选公钥、核心签名和字节、代际、兼容指纹、版本、防降级、出厂版 `runtime/<runtimeHash>.json` 及安装清单签名，逐项复查已列安装件。开发版允许缺平台，例如 `0.1.1-dev.9` 核心引用 `0.1.1-dev.3` 的七件时不补入其他版本的 DMG。核验后先写对应的运行指针，最后切换 `current.json`，不签名、不构建、不加号，也不会让已安装的新版降级。

安装材料不齐、只需启用已验收的核心更新时，用 `--core-only` 替代 `--factory-sha256 ...`，不改变安装指针；附有安装索引的出厂版不能借此跳过校验。常规核心更新不重新制作安装件；已有设备不因安装件版本变化而重装。

### 开发安装件与补签

`.venv/bin/python scripts/build_client.py --runtime` 递增开发版本，按选定平台生成安装件，用本机独立开发密钥签名。安装件留在 `client/dist/<平台>/OBd-<版本>-<后缀>`；`client/bin/<出厂核心SHA256>/` 除核心三件还含 `installers.json` 和 `installers.sig`，允许仅包含本次构建的平台。`client/bin/runtime/<runtimeHash>.json` 记录 `{"sha256":"<出厂核心SHA256>"}`。后续仅构建核心时沿用 `runtimeVersion`，不覆盖这个指针，也不复制安装件清单。

需合入另一台机器生成的开发包时，先独立验收同一版本、同一出厂核心和平台内容，记录验收时确认的 SHA256。Mac 还必须按下节检查 Ad-hoc 身份、镜像及实际启动。当前核心更新后仍可给它引用的出厂版补包。若 `current.json` 已指向仅核心更新，从已验签清单的 `runtimeHash` 查 `client/bin/runtime/<runtimeHash>.json`，在构建机将 `OBD_CORE_DIR` 指向该摘要的出厂核心目录，复用对应开发公钥。将核验过的文件放回对应平台目录（如 `client/dist/darwin-arm64/`），用当前核心签名清单中的 `runtimeVersion` 作为出厂版本执行：

```bash
.venv/bin/python scripts/build_client.py --sign-installers "$FACTORY_VERSION" \
  --installer "mac-arm64.dmg=$REVIEWED_DMG_SHA256"
```

每个新增文件都要显式给出 `--installer 后缀=已核验的SHA256`，可重复。脚本不遍历目录找包；它验证当前核心签名、版本和底座，再复查文件格式、长度和摘要，保留并复核已有签名清单中的安装件。首次给旧开发包补签时需列出所有要合入的文件。不会递增版本、生成新密钥、重建核心或替换已签名安装件，不能对正式版、未被当前核心引用的历史版本或仅核心更新本身补签。补签不代替原生安装验收，不能直接拿待审文件现算的摘要冒充验收记录。

### Mac 专有适配器接口

正式版、beta／rc 和开发版的 Apple Silicon DMG 都使用**无开发者身份的 Ad-hoc 应用签名**：DMG 容器不签，内部 `.app` 必须签名，保留 hardened runtime。禁止发现或使用本机开发者证书、团队、账号和描述文件，不向 Apple 提交公证。此签名只能检查完整性，不能证明发行者身份或保证 Gatekeeper 放行。首次从网络下载后系统可能阻止打开，须先核实可信来源和摘要。原生启动验收不等于带下载隔离标记的首次打开测试。

macOS 代码签名、OBd 核心签名、构建回执签名相互独立。Ad-hoc 不改变核心通道：正式安装件仍用正式版本、固定的兼容正式节点和**仅含发行公钥**的启动器，不接受开发密钥。内置节点保持可执行且逐字节匹配固定摘要，禁止重签。

适配器是维护者在发行机上预先审阅、仓库外的绝对可执行文件（非符号链接，组和其他人无写权限），脚本固定其 SHA256。`--mac-public-key` 指向单行 base64 的 32 字节 Ed25519 **公钥**，与 OBd 正式签名公钥不同。适配器通过受控方式调用原生 Apple Silicon 构建服务；独立的回执签名私钥只在该服务管理。适配器需自行提供经授权的传输渠道，不转发本机 GitHub 凭据、SSH agent 或核心私钥。

1. 接口为 `<适配器绝对路径> <只读输入目录> <空输出目录>`，工作目录是输入目录，环境仅 `PATH`、独立的 `HOME`、`LANG`、`CI`。`request.json` 含 `schema:2`、`signingType:"adhoc"`、`version`、`target:"darwin-arm64"`、`nodeVersion`、`publicCommit`、`sourceFingerprint`、`files`（相对路径 → SHA256；不含 `request.json` 自身）。两端同步升级；旧 worker 不得处理新请求，旧回执不能复用。只传这些候选源码、所需 Web 品牌及主题资源、公开密钥、`core/` 三件、`node/bin/manifest.json` 和固定的 Darwin 节点，不上传仓库、`.git`、开发目录或凭据。
2. 原生端先比对请求、各文件和发行公钥签名，在新目录 `client/` 按锁文件 `npm ci --ignore-scripts --no-audit --no-fund`，以绝对路径 `OBD_CORE_DIR=<输入副本>/core` 运行 `node scripts/pack.cjs darwin arm64`。入口禁用证书发现，复用 `scripts/package.cjs` 的核心和节点检查。`package.json` 关闭 electron-builder 的身份签名、DMG 签名及公证，`scripts/mac-sign.cjs` 用 `@electron/osx-sign` 明确指定 `-`、跳过身份查找并强制完成签名。不要把 `-` 直接交给 electron-builder：当前版本会先按子串匹配钥匙串身份。
3. 校验 DMG 后只读挂载，对其中实际应用执行 `codesign --verify --deep --strict`，读取签名确认 `Signature=adhoc`、`TeamIdentifier=not set`、无 `Authority`；核对嵌套代码、应用标识、版本、arm64 程序、启动器、信任配置、工厂核心、配对脚本、扩展与内置节点。用空用户目录启动并确认进程打开了镜像中本版的出厂核心。任一检查失败均非零退出，不签成功回执。
4. 输出目录**仅** `OBd-<版本>-mac-arm64.dmg`、`receipt.json`、`receipt.sig`。回执 JSON 字段必须精确为 `{"schema":2,"signingType":"adhoc","requestSha256":"<request.json 原字节 SHA256>","target":"darwin-arm64","name":"<DMG 文件名>","bytes":123456789,"sha256":"<DMG SHA256>","codesignVerified":true,"notarized":false,"payloadVerified":true,"smokeVersion":"<版本>"}`。`receipt.sig` 为对 `receipt.json` 原字节的 Ed25519 签名（标准 base64）。本机核对受信回执、候选、输入未变、DMG 文件尾及字节摘要，回执留在 `results/client-mac/`，不上传。没有该受信构建能力时不能发布新底座。

提供独立参考实现 `scripts/release_support/client_mac_adapter.py`。维护者先审阅，将相同的独立脚本复制到两端仓库以外的受控位置（可执行），各放一个同名 `.json` 配置文件（权限 0600），不能把这些配置、私钥和主机地址纳入源码。发行脚本只接受仓库外审核过的适配器。两端需要 Python 3.11+；Mac 使用 Apple 芯片、arm64 Node.js 22.12+、可用的图形会话和 Xcode 原生工具链。确认适配器、Node、npm 和打包工具可执行，使用独立构建环境。

- 发行机配置：`host` 是 SSH 配置里的构建机别名；`sshConfig` 是受保护的 SSH 配置绝对路径，指定身份和已核验的主机密钥文件；`worker` 是 Mac 上已审核脚本的绝对路径。适配器禁用口令询问及代理转发，通过二进制管道传送只读输入和三件结果。
- Mac 配置仅允许两个字段，旧的 `identity`、`notaryProfile` 配置会被拒绝。`releasePublicKey` 为 `app/update/client_key.py` 中的公开值，`receiptKey` 为独立 Ed25519 回执私钥文件的绝对路径（0600）；把回执公钥的原始 32 字节编码为单行标准 base64，作为发行机 `--mac-public-key` 指定的文件。Mac 必须只允许已授权的维护者调用此工作进程。
- Mac 可独立运行 `python3 -I client_mac_adapter.py --inspect 安装镜像 构建目录 版本` 检查已有包。构建目录下需要匹配的 `core/`、`node/bin/`、`client/`（含安装好的工具）与公开验证密钥；开发包另需 `client/bin/development.pub`。此入口同样验签、验证实际内容并启动，不出具发行回执，不需要私钥。

### 本机离线复核

使用对应发行源码和公开密钥，在不提供任何凭据的环境下运行（仅举例）：

```bash
.venv/bin/python scripts/release.py client verify 1.3.0 --assets /path/to/thirteen-assets
.venv/bin/python scripts/release.py client verify 1.3.1 --assets /path/to/three-assets \
  --runtime-assets /path/to/thirteen-assets
```

`client verify` 不访问 GitHub、不启动打包、不写 Git 或运行状态。仅核心版本必须提供它指向的完整底座目录；完整版本不另传底座。命令用发行公钥分别验签核心及安装件清单，核对底座、准确附件集合和安装件文件格式、大小及实际 SHA256，不接受未签名的十一件包。离线复核不检查 Mac 代码签名状态，不能替代发行时的原生验收，也不是跳过发布门禁的开关。

## 给模型的简短规范

> 发布能力只保留为独立维护脚本，不注册产品工具。核心入口是 `.venv/bin/python scripts/release.py`；可选 `scripts/release_local.py` 提供前台适配和摘要。凭据仅通过维护进程环境传入，容器权限只按已获得的本轮授权传参。正常阶段连续推进；失败看摘要、修正具体问题并 resume 同一运行，不重新 start，不降低验证门禁，不手工升版、重复全测或另跑演练。发布不更新在线前端、不重启本机服务。公开源码及注释不包含私有维护资料。主控、节点、OBd 分别使用 `release.py`、`release.py node`、`release.py client` 的 `start`／`resume --detach` 和对应的 `wait`，同一时间只走一条线。预检读 GitHub，所需验证通过后才推临时分支。节点和客户端的 tag 分别为 `node-v<版本>`、`client-v<版本>`，均不标 Latest；主控安装 ZIP 不带节点或客户端程序。版本只发 beta、rc 或正式版（`X.Y.Z-beta.N`／`X.Y.Z-rc.N`／`X.Y.Z`，由脚本写入），须比该线已发布的都新，比较一律用 `app/versioning.py`；beta／rc 是 GitHub 预发布；发布后本机自动改为下一个补丁版本的 `dev.1` 并本地提交，不推送。
