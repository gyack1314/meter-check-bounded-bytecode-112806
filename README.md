# 离线仪表检查程序的有界执行与读数交接

读数是本地合成的一次性票据。reserve 表示占用但未消费，confirm 才确定消费，release 解除尚未消费的预留。未备读数时 stop 缺测，完成的回执可以在两个盒间交接。预算由 unitCosts 定义，default 用于未单列的指令。每种盒的字节格式和各指令宽度由项目定义并作为工件格式供验证端使用。

资料目录 inputs 包含 inspection.meter、targets.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
