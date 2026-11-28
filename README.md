# 离线仪表检查程序的有界执行与读数交接

读数是本地合成的一次性票据。reserve 表示占用但未消费，confirm 才确定消费，release 解除尚未消费的预留（该票据在本次运行中不再发出）。未备读数时 stop 缺测，完成的回执可以在两个盒间交接。预算由 unitCosts 定义，default 用于未单列的指令。每种盒的字节格式和各指令宽度由项目定义（src/formats.mjs）并作为工件格式供验证端使用。

资料目录 inputs 包含 inspection.meter、targets.json。资料入口只检查文件和 JSON 外层格式。

## 工具链

- `src/meter-lang.mjs`：检查语言（条件、定上限重复、预留/交回/确认、阶段结果、stop/return）的词法、语法与静态校验。
- `src/compiler.mjs`：按型号能力编译字节工件。desktop 用 loop 回边；无 loop 的型号把定上限重复展开为顺序代码。控制流可变换，但每条指令保留源行号，守住源规则的实际确认与可观测读数顺序。
- `src/verifier.mjs`：安装前验证。按该型号可理解的字节说明解码检查；在分支合流处做数据流分析，确定什么量和读数权限仍可用——路径上允许放弃预留，但不允许在没有权限时确认；循环必须经由固定上限的 loop；并按 unitCosts 报告可行路径最大成本（体积装得下也可能存在超额路径）。
- `src/vm.mjs`：盒上执行器。实际路径成本超过该型号操作额度即中止，该次运行失去资格；产出带工件身份、检查对象和票据处置的回执。
- `src/source-interp.mjs`：源级参考解释器，复核端用它独立重放源规则。
- `src/reviewer.mjs`：独立复核。核对回执采用的源规则版本，重新验证工件字节、重新执行工件核对实际路径与预算，并用跨回执票据台账判断票据转移能否同时成立。每张票据只允许确认一次：先前已确认的部分仍要可查，后来的冲突限制签收，但不连带作废同一回执的独立结果。被截断的回执只能说明部分结果，不能作为已经确认该读数的全程依据。失配时给出原检查步骤（源行号与文本）、受影响的票据和检定结果。
- `bench.mjs`：验收台。编译自定义流程、安装两类工件、实际运行并交接回执，再调用复核入口检查可采信范围。
- `review.mjs`：复核入口 CLI，从验收台导出的会话文件独立复核。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。

运行验收台（编译、安装、运行 targets.json 中的 events 与 alternate 场景并复核）：

```sh
node bench.mjs                 # 全部场景
node bench.mjs --scenario events
node bench.mjs --source 自定义.meter --emit-session out/
node review.mjs out/session-events.json C1
```
