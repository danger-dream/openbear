# 内应用 Python 执行器（协议 1）

`Present` 展示、已保存的任务结果和 `ob:` 内建操作不依赖 Python 执行器。只有命中 `python:…` 的操作才派发。控制器持有唯一任务账本；应用模块**只在单独的 Python 工作进程中导入**。配套服务可选，不能把本地普通进程说成访客沙盒。

## 安装与自检

- 自用：Linux、项目 Python ≥ 3.11、`libseccomp.so.2`、进程组、rlimit、可读取的 `/proc/meminfo`、可写的专用数据目录。直接复用 OpenBear 的锁定 Python 环境启动监督器；工作进程用 `-IBSu`，不加载项目 site-packages、不安装应用依赖。Debian/Ubuntu 上系统库对应 `libseccomp2`。
- 访客/受限导入：在上述条件外，执行侧还需要 `/usr/bin/bwrap`（支持 `--disable-userns` 和 `--size` 的 bubblewrap）、发行版 `/usr/bin/python3` ≥ 3.11、干净的 Debian 风格 multiarch 系统库目录，以及可用的非特权 user/mount/PID/network/IPC/UTS namespace。不要为了运行后台给主控容器加特权、宿主 Docker socket 或放宽宿主访问控制。普通容器禁用这些能力时，保留界面、已有结果与满足条件的其他操作。
- 启动时各运行条件分别经过固定的无业务数据求和自检。`service.runner.capabilities()` 返回 `executor`（`process` 或 `companion`）、`local`（可跑可信自用）、`restricted`、`localReason`、`restrictedReason`，可用时还有 `runtime`（实际 Python 版本）、`protocol`、`limits`。**以探测结果为准**，不是看到命令就算通过。更换运行时后需重新自检。自用与受限运行时可能不同。
- `executor_unavailable` 检查 Linux 运行条件、libseccomp 和数据盘；`restricted_unavailable` 检查发行版 Python、bubblewrap 及内核隔离条件。`isolation_unsupported` 表示当前受限模式不能提供该资源或网络授权，改用无绑定离线计算、可信的受控操作或静态结果。`dependency_missing` 表示运行时/依赖不满足，不能在控制器里补跑。`quota_exceeded` 表示存储、内存、并发或速率预算不足。

### 可选独立配套服务

同一宿主、每个主控一个独立服务实例。配套端安装本项目及其锁定的运行依赖，在项目目录执行以下命令（路径仅为示意）：

```sh
.venv/bin/python -m app.inner_apps.execution.companion \
  --socket /run/ob-inner/executor.sock --root /var/lib/ob-inner-worker
```

主控的服务环境中设置 `OPENBEAR_INNER_EXECUTOR_SOCKET=/run/ob-inner/executor.sock`。Docker 可只挂载专用 socket **目录**到主控，路径可不同；不共享主控数据、代码工作目录或宿主管理端口。socket 目录应预先由管理员建立，仅允许相应服务用户访问，禁止其他用户替换 socket。配套端 `--root` 为独占的私有临时工作根，不能指向主控 `Runner` 的根。请用操作系统的用户、内存/CPU/磁盘限额约束整个配套服务。

默认两端同 UID，通过 Linux `SO_PEERCRED` 双向校验；socket 权限为 `0600`。不同服务用户时，分别指定配套端 `--controller-uid <主控UID>` 和主控环境 `OPENBEAR_INNER_EXECUTOR_UID=<配套端UID>`，由管理员保证目录可穿越、socket 所有者设置和 UID 映射可行。两端必须是受信任的服务用户，不能与访客程序共用主机账号。不监听 TCP，不应转发为公网服务。`executor_offline` 检查进程、路径及挂载，`executor_identity_mismatch` 核对 UID，`executor_incompatible` 安装支持协议 1 的匹配版本。选择了配套端就不会偷偷切换到本机。升级前停止接收新任务，核实在途运行，保持专用目录和地址不变；相邻发行版本应保留协议 1。

协议为 Unix stream 上的一问一答，每帧一行 UTF‑8 JSON，上限 3 MiB。请求 `[1, controllerGeneration, method, argsArray]`，回执 `{protocol:1,value:...}` 或 `{protocol:1,error:code}`。`claim()` 完成自检结果协商并领取控制代次，旧代次失效；`dispatch(record,request)` 按私有票据登记；`read(ticket,stopReason?)` 读取运行快照，并续约或请求停止；`ack(ticket)` 在持久化终态后释放配套端缓存；`revoke(appId,scope)` 停止范围内进程；`pin(keys)` 续期已授权的驻留。它是可信宿主间的内部接口，不是对应用开放的网络 API。

## 写一个操作

清单中的 action 示例：

```json
{
  "name":"sum", "handler":"python:backend/main.py:run", "mode":"task", "effect":"compute",
  "input":{"type":"object","properties":{"n":{"type":"integer","minimum":1,"maximum":1000}},"required":["n"],"additionalProperties":false},
  "output":{"type":"integer"}, "resume":"checkpoint",
  "limits":{"timeoutSeconds":30,"memoryMiB":128,"cpuSeconds":10}
}
```

`doc.files['backend/main.py']`：

```python
def run(args, ctx):
    n = args['n']
    start, result = ctx.resume or [0, 0]
    ctx.step('开始计算', start=start)
    for i in range(start, n):
        result += i
        if (i + 1) % 100 == 0:
            ctx.checkpoint([i + 1, result])
            ctx.progress({'processed': i + 1, 'total': n})
    return result
```

- 支持同步或 `async def` 的 `run()`、`run(args)`、`run(args,ctx)`。同包模块可写 `from backend.maths import total`。只交付 `backend/` 内 Python 模块（各级用 Python 标识符、总计 ≤128 个文件/2 MiB），不执行安装脚本。可 `import ob` 使用与 `ctx` 同名成员，推荐显式传 `ctx`。不要在驻留模块全局保存上次调用的上下文。
- `ctx.run_id`、`ctx.bindings[槽名]`、`ctx.resume`；`ctx.step(name, **fields)`、`ctx.progress(value[, message])`、`ctx.partial(value)`、`ctx.checkpoint(value)`、`ctx.wait_for_input(message)`。`wait_for_input` 退出进程并持久化 `waiting`，不能把超时当授权。返回值、步骤和断点都用 JSON；进度未知就只传实际数量，不能当成百分比。`print`、异常堆栈不作为回执。结果按 action.output 校验，不支持远端引用、正则类 schema。
- 绑定仅由宿主授权后经私有管道传入**该次**可信运行。不能把秘密放进源码、args、视图、步骤、结果、断点或文件。执行器不保存槽值，阻止明文回显，不替应用保证拿到明文后不会另存、转换或外传。含绑定的操作禁用驻留与断点。访客及受限导入只支持无绑定、无网络的离线计算，不传主人的数据快照、绑定、账户、工具或调用能力。

## 宿主调用与恢复

`Runner(root: Path)` 使用独立 `runs.db` 及 `work/`；同一根只允许一个控制器。先 `await runner.start()`，退出时 `await runner.close()`。所有业务入口先由宿主核对调用者、来源、已批准版本、输入结构、真实资源、操作权限和确认；`scope`、`restricted`、`bindings` 不接受应用自行指定。

```python
receipt = await runner.submit(doc, action, args, scope='owner', request_id=request_id,
                              bindings={}, restricted=False)
current = await runner.task(receipt['runId'], scope='owner', after=last_seq)
```

- 所有方法除 `capabilities()` 外均异步。`scope` 是 `owner`、`model:<conversation_uuid>` 或 `guest:<shareId>:<visitorId>`，任务查询、停止、`list(scope)` 和重试都精确隔离。`revoke(app_id, scope=...)` 另支持 `model:` 和 `guest:<shareId>:` 前缀；分享撤销会保留禁用记录。宿主必须先阻止新授权，调用撤销，再核对终态。撤销或停止不能撤回外部已发生的后果。
- 提交先持久化再派发。同范围、应用、操作、请求键重试复用原运行，参数、版本、代码、隔离条件或槽名冲突报 `request_conflict`。相同请求键绝不表示“再跑一次”。执行器只持久化参数摘要，不存整份实参。`mode:call` 默认短等约 0.6 秒；`task` 立即返回；都带 `runId,state,seq,steps,progress,outputs,result,error` 及版本、来源、预算、时间等。只有 `completed` 才是成功。断开网页不取消任务。`task(...,after=seq)` 仅补增量步骤；保留最近 64 条，游标过旧时 `reset:true`，以当前快照为准。`list` 返回最多 100 条轻量摘要，运行中优先。`cancel(run_id,scope=...)` 可能返回 `cancelling`，以最终 `cancelled` 为准。
- `queued` → `running` → `completed` / `failed` / `partial` / `cancelled`。待输入为 `waiting`。执行器失联进入 `verifying`，不补发业务。配套端运行租约为 20 秒，在租约内主控重启可以接管；租约过期自动停机，终态短时缓存等待主控认领。同机工作进程随主控退出。执行器自身重启且缺少回执时记 `interrupted`；潜在外部效果不明记 `unknown` 或 `effectUnknown:true`，先向真实系统核实，不承诺外部“恰好一次”。改变执行器地址不能用新端点证明旧任务已结束。
- 只有明确声明 `resume:'checkpoint'` 或 `checkpoint:true`、无绑定、非驻留、纯计算或受限隔离、**实际写入了检查点**的任务才支持断点。已中断且有断点时为 `paused`。可信宿主需重新检查权限、验证断点语义和重复执行安全性，明确恢复时 `await runner.resume(run_id, doc, action, args, scope=..., request_id=原键, bindings={}, restricted=...)`，核对原版本及请求摘要后沿用同一 runId，递增 attempt；`ctx.resume` 给出最近断点。仅重试 `submit` 不会恢复。`waiting` 无可用断点时只能取消或重新决定；清单自称安全不是外部业务可重复的证据。
- `mode:resident`（或 `service`）仅限可信、无绑定操作，同范围/版本/代码/操作串行复用进程，默认空闲 5 分钟回收，资源紧张时可提前回收空闲进程。需要开机预热的，**只有宿主在主人另行确认后**才能 `await runner.keep_resident(doc,action)`；每应用一个批准版，在私有库保存独立启动快照。下一次启动在同执行端只导入该版模块，不调用旧业务函数、不重放参数；模块顶层不得做业务写入。`revoke(app_id,scope='owner')` 同时删除启动许可、关闭驻留。连续失败退避，三次后暂停 5 分钟，不无限重启。`resume` 与 `keep_resident` 是宿主接口，不是网页可直接调用的操作。

## 资源与边界

默认单进程、CPU 60 秒、地址空间 192 MiB、墙钟 120 秒；action.limits 可指定整数。自用上限分别 900 秒/512 MiB/3600 秒，受限 120 秒/256 MiB/300 秒，最低内存 64 MiB。驻留进程 CPU 限额累计。整机最多 1–4 个并行任务、每应用 2 个、每分享 1 个；活动含排队上限分别 16/6/3，每访客最多 1 个。每分钟请求上限 180/60/30；回执总量达到 2 GiB、单应用 512 MiB、分享 128 MiB 后拒绝新任务，不为腾空间删除历史记录。进程限制描述符、核心转储和文件大小；输出单帧 256 KiB、事件最多 1024 条，普通事件 4 KiB、部分结果最多 16 个。工作目录任务结束回收，异常退出后下次启动清理。

自用进程组、父进程死亡信号、seccomp 禁止创建子进程/线程或另启程序、独立临时目录和 32 MiB 工作目录巡检是故障防护，**不是对恶意代码的安全边界**，也不是宿主全盘配额。自用进程可按服务账号权限访问系统和网络。受限进程另有独立命名空间、沙盒内非特权 UID、移除全部 capabilities、无主机业务目录挂载的最小只读系统运行时、16 MiB 临时工作盘、系统调用白名单和断网。无法建立隔离时拒绝该操作；既不回退自用模式，也不在主控进程导入应用代码。
