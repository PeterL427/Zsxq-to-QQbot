# 知识星球 → QQ群/飞书群 转发 守护进程
# 轻量版：只走知识星球 API 通道，不装 Playwright 备选
FROM node:20-slim

# 时区（日志按北京时间）
ENV TZ=Asia/Shanghai
RUN ln -snf /usr/share/zoneinfo/$TZ /etc/localtime && echo $TZ > /etc/timezone

WORKDIR /app

# 装依赖（仅 ws，很小）
COPY package.json package-lock.json* ./
RUN npm config set registry https://registry.npmmirror.com && npm install

# 代码通过 volume 挂载，不 COPY（方便改 config 不重新构建）
CMD ["node", "daemon.mjs", "--log-dir", "./logs"]
