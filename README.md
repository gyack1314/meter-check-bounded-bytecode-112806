# 离线仪表检查程序的有界执行与读数交接

读数是本地合成一次性票据。reserve 放置唯一预留但未消费，confirm 消耗，release 解除尚未消费的预留。体积为字节，预算为一次运行阶段的合成操作单位。源码诊断使用文件与行号。 预算由目标的 unitCosts 定义，default 适用于未单列的指令。 低值票据释放后保存在历史中，下一次轮询读取新到达的票据。历史票据可由复核方使用，原程序不会再次预留该票据。

资料目录 inputs 包含 inspection.meter、targets.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
