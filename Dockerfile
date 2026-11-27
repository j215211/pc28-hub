# 52·数据中枢 · Node.js 内置 SQLite 版
# node:sqlite 需要 Node >= 22.13，这里固定使用 Node 24
FROM node:24-bookworm-slim

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    TZ=Asia/Shanghai

WORKDIR /app

# 项目零第三方依赖，不需要 npm install
COPY package.json ./
COPY server.js ./
COPY lib ./lib
COPY assets ./assets
COPY index.html login.html register.html maintenance.html admin.html ./

# 数据目录：首次启动会自动建库并回补开奖数据
# 安装 tzdata，保证开奖时间按 Asia/Shanghai 解析
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends tzdata \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /app/data \
    && chown -R node:node /app

USER node

EXPOSE 3000
VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]