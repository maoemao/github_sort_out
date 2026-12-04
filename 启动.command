#!/bin/zsh
cd -- "${0:A:h}"
if ! command -v node >/dev/null 2>&1; then
  echo '未找到 Node.js，请先安装 Node.js 22.18 或更高版本。'
  read -r '?按回车关闭…'
  exit 1
fi
echo '启动后请打开终端显示的 http://127.0.0.1:4318 地址。'
npm start
read -r '?服务已停止，按回车关闭…'
