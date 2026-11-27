# 部署文档 · 52 数据中枢

本文档适用于当前版本（Node.js 内置 SQLite 版）。按顺序执行即可完成宝塔 / Linux 服务器部署、反向代理、HTTPS、备份与升级。

---

## 1. 运行要求

| 项目 | 要求 |
| --- | --- |
| Node.js | `>= 22.13`，推荐 `24 LTS` |
| 数据库 | Node 内置 `node:sqlite`，无需 MySQL / Redis |
| 第三方依赖 | 无，不需要 `npm install` |
| 操作系统 | Linux x64（CentOS 7 / Debian / Ubuntu 均可） |
| 反向代理 | 宝塔 Nginx（推荐）或其他 Nginx |
| 进程数 | **只能 1 个 Node 进程**（SQLite 单写者，多进程会抢锁） |

> **Node 16.20.1 无法运行本项目**  
> 项目使用了 `node:sqlite`（Node 22.5+ 才有，22.13+ 免实验参数）和全局 `fetch`（Node 18+ 才有）。  
> 宝塔 PM2 管理器自带的 16.20.1 不满足要求，启动时会直接提示并退出。  
> 正确做法是**单独安装 Node 22/24**，让本项目用它启动；宝塔原来的 Node 16 可以继续给其他站点使用。

### 1.1 先检查系统 glibc

```bash
ldd --version | head -n 1
uname -m
```

- `x86_64` 且 glibc **>= 2.28**（Ubuntu 20.04+、Debian 10+、CentOS 8+、Rocky/Alma 8+）：使用官方 Node 24。
- `x86_64` 且 glibc **= 2.17**（典型 CentOS 7）：使用 unofficial 的 `glibc-217` 构建。

---

## 2. 安装独立 Node

安装到独立目录，不替换系统 Node，也不影响宝塔面板。

### 2.1 CentOS 7（glibc 2.17）

```bash
mkdir -p /www/server/nodejs
cd /www/server/nodejs

wget https://unofficial-builds.nodejs.org/download/release/v22.23.5/node-v22.23.5-linux-x64-glibc-217.tar.gz
tar -xzf node-v22.23.5-linux-x64-glibc-217.tar.gz
mv node-v22.23.5-linux-x64-glibc-217 node-v22.23.5

/www/server/nodejs/node-v22.23.5/bin/node -v
# 应输出 v22.23.5
```

### 2.2 Ubuntu / Debian / CentOS 8+（glibc >= 2.28）

```bash
mkdir -p /www/server/nodejs
cd /www/server/nodejs

# 以 Node 24 LTS 为例，按实际版本号替换文件名
wget https://nodejs.org/dist/v24.15.0/node-v24.15.0-linux-x64.tar.xz
tar -xJf node-v24.15.0-linux-x64.tar.xz
mv node-v24.15.0-linux-x64 node-v24

/www/server/nodejs/node-v24/bin/node -v
```

### 2.3 验证 SQLite 与 fetch

```bash
/www/server/nodejs/node-v22.23.5/bin/node -e "
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(':memory:');
console.log('sqlite ok', typeof fetch);
"
```

输出 `sqlite ok function` 即可。如果这里报错，说明 Node 版本仍然过低。

---

## 3. 上传项目与权限

### 3.1 需要上传的文件

```text
server.js
package.json
index.html
login.html
register.html
maintenance.html
admin.html
assets/
lib/
data/              # 首次可传空目录，程序会自动创建数据库
DEPLOY.md
```

不需要上传：

```text
node_modules/      # 项目零依赖，不存在
_server.log        # 本地测试日志
*.log
```

### 3.2 设置目录权限

宝塔的 Nginx / PHP 一般使用 `www` 用户，Node 进程也建议用 `www` 运行：

```bash
cd /www/wwwroot/你的站点目录

chown -R www:www .
chmod -R u+rwX,g+rwX .

mkdir -p data
chown -R www:www data
```

`data/` 必须可写，否则数据库、预测账本、开奖仓库都无法保存。

### 3.3 建议目录

```text
/www/wwwroot/pc28/          ← 项目根目录
├── server.js               ← 启动入口
├── lib/
├── assets/
├── data/
│   ├── app.db              ← 平台库：用户 / 会话 / 授权码 / 设置 / 审计
│   ├── predictions.db      ← 预测账本 + 最高连中/连错
│   ├── draws.json          ← 开奖数据仓库
│   ├── formulas.json       ← 算法缓存
│   └── backups/            ← 后台“备份”生成的快照
└── ...
```

---

## 4. 启动 Node 服务

推荐 **systemd**。它比宝塔 PM2 更稳定，也完全不受宝塔 Node 16 的限制。

### 4.1 systemd（推荐）

创建服务文件：

```bash
cat > /etc/systemd/system/pc28.service <<'EOF'
[Unit]
Description=52 Data Hub (Node.js)
After=network.target
Wants=network-online.target

[Service]
Type=simple
User=www
Group=www
WorkingDirectory=/www/wwwroot/你的站点目录
Environment=NODE_ENV=production
Environment=PORT=3000
Environment=HOST=127.0.0.1
ExecStart=/www/server/nodejs/node-v22.23.5/bin/node server.js
Restart=always
RestartSec=3
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
EOF
```

> 把 `WorkingDirectory` 改成实际项目目录；  
> 把 `ExecStart` 改成实际 Node 路径（Node 24 则是 `/www/server/nodejs/node-v24/bin/node`）。

启动并设置开机自启：

```bash
systemctl daemon-reload
systemctl enable --now pc28
systemctl status pc28 --no-pager
```

查看日志：

```bash
journalctl -u pc28 -f
```

本机验证：

```bash
curl http://127.0.0.1:3000/api/health
```

正常会返回 `{"ok":true,...}`。

### 4.2 PM2（备选）

如果坚持使用 PM2，需要保证 PM2 本身也由新 Node 启动：

```bash
export PATH=/www/server/nodejs/node-v22.23.5/bin:$PATH
node -v                              # 必须是 22.13+
npm i -g pm2
cd /www/wwwroot/你的站点目录
pm2 start server.js --name pc28 --update-env
pm2 save
pm2 startup
```

不要用宝塔 PM2 管理器里默认的 Node 16 启动本项目。

### 4.3 首次启动说明

- 首次启动会自动创建数据库表；
- 开奖仓库为空时会自动回补最近约 2 天数据；
- 平台没有管理员时会提示打开 `/login.html` 创建首个管理员；
- 默认监听 `0.0.0.0:3000`；放在 Nginx 后面时建议设置 `HOST=127.0.0.1`，只允许本机访问。

---

## 5. 宝塔站点与 Nginx 反向代理

### 5.1 新建站点

宝塔 → 网站 → 添加站点：

- 域名：你的域名
- PHP 版本：**纯静态**
- 数据库：不创建

不要用“Node 项目”功能绑定项目的 Node 16 版本；Node 进程由 systemd/PM2 管理，宝塔只负责 Nginx 和 SSL。

### 5.2 配置反向代理

宝塔 → 网站 → 设置 → 反向代理 → 添加反向代理：

- 代理名称：`pc28`
- 目标 URL：`http://127.0.0.1:3000`
- 发送域名：`$host`

或直接编辑站点 Nginx 配置：

```nginx
server {
    listen 80;
    server_name your-domain.com;

    # 可选：强制 HTTPS
    # return 301 https://$host$request_uri;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;

        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        proxy_connect_timeout 10s;
        proxy_read_timeout    60s;
        proxy_send_timeout    60s;
    }
}
```

重点：

- **不要**把站点根目录静态指向项目目录，否则 `data/app.db` 有被直接下载的风险；
- 全部请求都代理给 Node，由 Node 内部做登录和权限判断；
- 不需要 WebSocket；
- 建议在宝塔申请 Let's Encrypt SSL 并开启强制 HTTPS。复制记录功能在 HTTPS 下使用系统剪贴板 API，HTTP 下会自动走兼容复制。

### 5.3 安全加固（可选但推荐）

即使 Node 已经禁止访问 `data/`、`lib/`、`server.js`，仍建议在 Nginx 再加一层：

```nginx
location ~ ^/(data|lib)/ {
    deny all;
}

location ~ ^/(server\.js|package\.json)$ {
    deny all;
}
```

---

## 6. 首次初始化

1. 打开 `https://你的域名/login.html`；
2. 系统无管理员时，页面会进入初始管理员创建流程；
3. 创建管理员后立即登录；
4. 进入后台 `/admin.html`：
   - **平台设置**：站点名称、公告、是否要求登录、是否开放注册；
   - **休市窗口**：默认每天 `18:58 – 19:33` 停止上游拉取，可按需修改；
   - **数据同步**：开奖采集间隔、算法刷新间隔；
   - **访问控制**：授权码默认前缀（2–12 位字母/数字）；
   - **数据库**：查看文件、备份、压缩、按表清理。
5. 生成授权码，交给用户注册使用。

### 6.1 验证清单

```bash
# 1. Node 进程
systemctl status pc28 --no-pager

# 2. 本机健康检查
curl -s http://127.0.0.1:3000/api/health

# 3. 外网首页 / 登录页
curl -I https://你的域名/
curl -I https://你的域名/login.html

# 4. 查看实时日志
journalctl -u pc28 -f
```

后台首页能看到“数据仓库、最近同步、账号数、休市窗口”即正常。

---

## 7. 日常运维

### 7.1 常用命令

```bash
systemctl start pc28
systemctl stop pc28
systemctl restart pc28
systemctl status pc28 --no-pager
journalctl -u pc28 -n 200 --no-pager
journalctl -u pc28 -f
```

PM2 用户：

```bash
pm2 status
pm2 logs pc28
pm2 restart pc28
```

### 7.2 备份

推荐在后台 **数据库 → 备份** 点击备份。会生成：

```text
data/backups/snap-YYYYMMDDHHMMSS/
├── app.db
├── predictions.db
├── draws.json
└── formulas.json
```

手动备份（建议低峰期）：

```bash
systemctl stop pc28
cd /www/wwwroot/你的站点目录
tar czf /www/backup/pc28-$(date +%F-%H%M).tar.gz data/app.db data/predictions.db data/draws.json data/formulas.json
systemctl start pc28
```

> SQLite 使用 WAL 模式，直接复制 `app.db` 时最好先停服务，或使用后台“备份”功能（会先 checkpoint）。

### 7.3 恢复

```bash
systemctl stop pc28
cd /www/wwwroot/你的站点目录
cp data/app.db data/app.db.bak
cp data/predictions.db data/predictions.db.bak

# 从备份目录复制回来
cp /www/backup/xxx/app.db data/app.db
cp /www/backup/xxx/predictions.db data/predictions.db
cp /www/backup/xxx/draws.json data/draws.json
cp /www/backup/xxx/formulas.json data/formulas.json

chown -R www:www data
systemctl start pc28
```

### 7.4 升级代码

```bash
# 1. 备份
systemctl stop pc28
tar czf /www/backup/pc28-before-upgrade-$(date +%F-%H%M).tar.gz data/

# 2. 覆盖代码（保留 data/）
#    上传新的 server.js / lib / assets / *.html / package.json
cd /www/wwwroot/你的站点目录
chown -R www:www .
chmod -R u+rwX,g+rwX .

# 3. 启动
systemctl start pc28
systemctl status pc28 --no-pager

# 4. 验证
curl -s http://127.0.0.1:3000/api/health
journalctl -u pc28 -n 80 --no-pager
```

数据库表会在启动时自动补建/迁移，无需手工执行 SQL。

### 7.5 单表清理

后台 → 数据库 → 数据表，每张表可单独清理：

| 表 | 行为 |
| --- | --- |
| `users` | 清理其他用户，保留当前登录管理员 |
| `sessions` | 清理其他会话，保留当前浏览器会话 |
| `codes` | 清空授权码，不影响已注册用户 |
| `audit` | 清空审计，保留本次清理记录 |
| `settings` | 恢复默认设置 |
| `predictions` | 清空预测记录并重置最高连中/连错 |

清理不可恢复，操作前先备份。

---

## 8. 常见问题

### 8.1 启动提示 Node 版本过低

```text
[启动失败] 当前 Node.js 版本：16.20.1
```

说明 systemd/PM2 用了宝塔自带的 Node 16。把 `ExecStart` 改成独立 Node 的绝对路径，并重启：

```bash
systemctl daemon-reload
systemctl restart pc28
```

### 8.2 端口被占用 `EADDRINUSE`

```bash
ss -lntp | grep 3000
# 或
netstat -lntp | grep 3000
```

停掉占用进程，或修改 systemd 里的 `Environment=PORT=3001` 并同步修改 Nginx 代理地址。

### 8.3 访问域名 502 Bad Gateway

依序检查：

```bash
systemctl status pc28 --no-pager
curl -v http://127.0.0.1:3000/api/health
journalctl -u pc28 -n 100 --no-pager
```

常见原因：Node 没启动、端口不一致、`HOST` 绑定错误、Nginx 代理目标写错、服务器防火墙拦截本机回环（少见）。

### 8.4 页面一直跳到登录页

项目默认 `require_login = true`。登录后仍有问题，检查：

- 浏览器是否禁用 Cookie；
- 是否 HTTPS 下访问但代理没有传 `X-Forwarded-Proto`；
- 是否在后台把“要求登录”关闭后又清空了设置表（会恢复默认开启）。

### 8.5 数据不更新 / 一直显示“等待”

- 每天 `18:58 – 19:33` 是休市窗口，停止上游拉取属于正常现象；
- 后台 → 平台设置，确认“开奖自动采集”“算法自动刷新”已开启；
- 上游接口可能临时不可用，查看日志：

```bash
journalctl -u pc28 -n 150 --no-pager | grep -E "upstream|sync|formula|error"
```

### 8.6 `SQLITE_BUSY` / 数据库被锁

- 确认只跑了 **1 个** Node 进程：

```bash
ps aux | grep "node server.js" | grep -v grep
```

- 不要同时用多个 PM2 实例或 systemd + PM2 双开；
- 后台“压缩数据库”会短暂锁库，建议低峰操作。

### 8.7 权限错误 / 无法写数据库

```bash
chown -R www:www /www/wwwroot/你的站点目录
chmod -R u+rwX,g+rwX /www/wwwroot/你的站点目录
systemctl restart pc28
```

### 8.8 忘记管理员密码

用 Node 直接重置（把用户名和密码替换掉）：

```bash
cd /www/wwwroot/你的站点目录
/www/server/nodejs/node-v22.23.5/bin/node -e "
const auth = require('./lib/auth');
const appDb = require('./lib/appDb');
const u = auth.findUserByName('admin');
if (!u) { console.log('用户不存在'); process.exit(1); }
appDb.getDb().prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(auth.hashPassword('新密码至少6位'), u.id);
appDb.getDb().prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
console.log('已重置', u.username);
"
```

### 8.9 复制记录失败

- 优先使用 HTTPS；HTTP 下会自动使用 `execCommand` 兼容复制；
- iOS / 微信内置浏览器如果仍拦截剪贴板，可长按弹框文字手动选择；
- 复制内容固定为最近 10 期：`期号 / 单双 / 大小 / 双组 / 结果`，结果按双组判定。

### 8.10 宝塔只提供 Node 16.20.1

这不是系统限制，而是宝塔某个管理器的默认版本限制。按第 2 节单独安装 Node 22/24，再按第 4 节用 systemd/PM2 启动即可，宝塔只负责 Nginx。

如果服务器完全不允许安装任何新 Node，才需要考虑 Node 16 兼容改造（`better-sqlite3` + `fetch` polyfill）；当前版本不包含该兼容层。

---

## 9. 安全清单

- [ ] 管理员使用强密码，首次登录后立即修改；
- [ ] 全站 HTTPS，开启强制跳转；
- [ ] Node 绑定 `127.0.0.1`，只通过 Nginx 对外；
- [ ] 站点根目录不要直接静态暴露项目目录；
- [ ] Nginx 额外屏蔽 `/data/`、`/lib/`、`server.js`、`package.json`；
- [ ] `data/` 权限仅 `www` 可读写；
- [ ] 定期备份，并把备份文件放到站点目录之外；
- [ ] 定期检查 `journalctl -u pc28` 与后台审计日志；
- [ ] 只运行一个 Node 实例；
- [ ] 授权码按需生成，离职/失效用户及时停用。

---

## 10. 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `3000` | Node 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址；Nginx 反代建议 `127.0.0.1` |
| `NODE_ENV` | 无 | 建议 `production` |

启动参数：

```bash
node server.js                 # 正常启动
node server.js --backfill=14   # 回补 14 天后启动
node server.js --sync-only     # 只同步一次后退出
```

---

## 11. 快速部署命令汇总（CentOS 7 + systemd）

```bash
# 1. 安装 Node
mkdir -p /www/server/nodejs && cd /www/server/nodejs
wget https://unofficial-builds.nodejs.org/download/release/v22.23.5/node-v22.23.5-linux-x64-glibc-217.tar.gz
tar -xzf node-v22.23.5-linux-x64-glibc-217.tar.gz
mv node-v22.23.5-linux-x64-glibc-217 node-v22.23.5

# 2. 上传项目到 /www/wwwroot/pc28
cd /www/wwwroot/pc28
chown -R www:www .
chmod -R u+rwX,g+rwX .

# 3. 创建 systemd 服务（内容见第 4.1 节）
# 4. 启动
systemctl daemon-reload
systemctl enable --now pc28

# 5. 验证
curl http://127.0.0.1:3000/api/health

# 6. 宝塔添加站点 → 反向代理到 http://127.0.0.1:3000 → 申请 SSL
```

部署完成后打开 `https://你的域名/login.html` 创建管理员即可。

---

## 12. 宝塔 Docker 部署教程（可选）

项目已附带 `Dockerfile`、`docker-compose.yml` 和 `.dockerignore`。镜像基于 `node:24-bookworm-slim`，内置 `node:sqlite` 与 `fetch`，无需安装数据库或第三方依赖。

> SQLite 是单写者模型：**只能运行 1 个容器实例**，不要 `docker compose up --scale`，也不要在多个容器间共享同一个 `data/` 目录。

### 12.1 在宝塔面板安装 Docker

1. 登录宝塔面板，进入 **软件商店**，搜索 **Docker 管理器**，点击安装（会同时安装 Docker Engine 与 Compose 插件）。
2. 安装完成后打开 **Docker** 菜单，首页能看到 Docker 版本、镜像数、容器数即表示就绪。
3. 国内服务器建议在 **Docker → 设置 → 镜像加速** 添加加速地址（如阿里云容器镜像服务的专属加速器），否则拉取 `node:24-bookworm-slim` 可能超时。
4. 打开宝塔 **终端** 验证：

```bash
docker --version          # 例如 Docker version 27.x
docker compose version    # 例如 Docker Compose version v2.29.x
```

如果提示 `docker compose` 不存在，在终端执行 `apt install docker-compose-plugin`（Debian/Ubuntu）或 `yum install docker-compose-plugin`（CentOS），再重试。

### 12.2 上传项目

通过宝塔 **文件** 面板或 FTP，把项目上传到：

```text
/www/wwwroot/pc28/
├── server.js
├── package.json
├── Dockerfile
├── docker-compose.yml
├── .dockerignore
├── lib/
├── assets/
├── index.html  login.html  register.html  maintenance.html  admin.html
└── data/          # 首次可先建空目录
```

**不需要** 上传 `node_modules`（项目零第三方依赖），也不要把本机的 `data/` 旧数据库覆盖到新服务器。

### 12.3 目录与权限

```bash
cd /www/wwwroot/pc28
mkdir -p data

# 容器内以 node 用户运行（uid=1000），需要保证 data 可写
chown -R 1000:1000 data
```

如果上传后的项目属主是 `www`，而 `www` 的 uid 恰好也是 1000，通常可以直接写；若启动日志出现 `SQLITE_CANTOPEN` 或数据库只读，执行上面的 `chown` 即可。

### 12.4 方式 A：宝塔 Docker 管理器（图形化）

适合不熟悉命令行的场景，全程在面板完成。

**第一步：构建镜像**

1. 打开 **Docker → 镜像 → 构建镜像**，弹出对话框中只有两个必填项。
2. **Dockerfile**：保持下拉框为「路径」，点击右侧文件夹图标，选择服务器上的
   `/www/wwwroot/pc28/Dockerfile`。
   - 对话框没有单独的“构建目录”字段，宝塔会以 **Dockerfile 所在目录**（即 `/www/wwwroot/pc28`）作为构建上下文，所以 `COPY lib ./lib` 这类路径能正常找到。
   - 如果文件夹图标里看不到该文件，先在宝塔「文件」中确认 `Dockerfile` 已上传到项目根目录（文件名区分大小写、无 `.txt` 后缀）。
3. **标签**：填写 `pc28-data-hub:latest`（格式为 `镜像名:版本`，不写 `:latest` 也可以，面板会自动补最新版）。
4. 点击 **提交**，构建日志出现 `Successfully tagged pc28-data-hub:latest` 即完成；失败时按日志里的 `COPY failed` / `no such file` 检查是不是选错了 Dockerfile 路径。

> 若你的宝塔版本在对话框中额外提供「构建目录 / 构建参数」，把构建目录同样设为 `/www/wwwroot/pc28`，其余留空即可。

**第二步：创建容器**

1. 打开 **Docker → 容器 → 创建容器**。
2. 镜像选择 `pc28-data-hub:latest`，容器名称填 `pc28-data-hub`。
3. **端口映射**：宿主机 `127.0.0.1`、端口 `3000` → 容器端口 `3000`。只填 `127.0.0.1` 可避免 3000 端口直接暴露公网，由宝塔 Nginx 统一对外。
4. **目录映射**：宿主机 `/www/wwwroot/pc28/data` → 容器 `/app/data`。
5. **环境变量**：`TZ=Asia/Shanghai`；如需改端口再加 `PORT=3000`、`HOST=0.0.0.0`。
6. **重启策略**：选择 `unless-stopped`（面板上显示为“总是”或“除非停止”）。
7. 点击创建，状态变为 `running` 后，用浏览器访问 `http://服务器IP:3000/api/health` 验证（若只绑定了 127.0.0.1，则先在终端 `curl http://127.0.0.1:3000/api/health`）。

> 图形化创建后，后续也可以在 **Docker → 容器 → 详情 → 日志** 查看运行日志；升级时先“停止 → 删除容器”，重新构建镜像后再按相同参数创建即可，`./data` 不受影响。

### 12.5 方式 B：docker compose（推荐）

命令行方式可复现、易升级，推荐长期使用：

```bash
cd /www/wwwroot/pc28
docker compose up -d --build
docker compose ps
docker compose logs -f pc28
```

验证：

```bash
curl http://127.0.0.1:3000/api/health
```

首次启动会自动建库、回补最近约 2 天开奖数据，然后打开：

```text
http://服务器IP:3000/login.html
```

创建首个管理员后进入 `/admin.html` 调整站点设置、休市窗口和采集间隔。

### 12.6 配合宿主机 Nginx / 宝塔站点

建议只让容器监听本机，避免 3000 端口直接暴露公网。编辑 `docker-compose.yml`：

```yaml
ports:
  - "127.0.0.1:3000:3000"
```

然后 `docker compose up -d` 重建容器，并在宝塔中添加站点：

1. **网站 → 添加站点**：填写域名，PHP 版本选“纯静态”，不要创建数据库。
2. 进入站点 **设置 → 反向代理 → 添加反向代理**：
   - 代理名称：`pc28`
   - 目标 URL：`http://127.0.0.1:3000`
   - 发送域名：`$host`
3. **设置 → SSL**：申请 Let's Encrypt 证书，开启“强制 HTTPS”。
4. 打开 `https://你的域名/login.html` 验证；`/api/` 路径不要开页面缓存。

SSL 建议始终放在最外层 Nginx（宝塔站点）上，容器内不再处理证书。

### 12.7 数据、备份与恢复

Compose 默认把容器内 `/app/data` 绑定到宿主机项目下的 `./data`：

```text
data/
├── app.db              # 用户 / 会话 / 授权码 / 设置 / 审计
├── predictions.db      # 预测账本 + 最高连中/连错 + 内置方案记录
├── draws.json          # 开奖仓库
├── formulas.json       # 算法缓存
└── backups/            # 后台备份快照
```

备份（建议先停容器再打包，或用后台“备份”功能）：

```bash
docker compose stop
tar czf /www/backup/pc28-docker-$(date +%F-%H%M).tar.gz data/
docker compose start
```

恢复：

```bash
docker compose stop
mv data data.bad
tar xzf /www/backup/pc28-docker-xxxx.tar.gz
chown -R 1000:1000 data
docker compose start
```

宝塔 **文件** 面板直接打包/解压 `data/` 目录也可以，效果相同；解压后记得恢复 `1000:1000` 属主。

如果希望数据放在 Docker 命名卷而不是项目目录，把 `volumes` 改成：

```yaml
volumes:
  - pc28-data:/app/data

# 文件末尾增加
volumes:
  pc28-data:
```

此时备份用：

```bash
docker run --rm -v pc28-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/pc28-data-$(date +%F).tar.gz -C /data .
```

### 12.8 升级

```bash
cd /www/wwwroot/pc28

# 先备份 data/
tar czf /www/backup/pc28-before-upgrade-$(date +%F-%H%M).tar.gz data/

# 覆盖 server.js / lib / assets / *.html / package.json / Dockerfile
docker compose up -d --build
docker compose ps
curl http://127.0.0.1:3000/api/health
```

数据库表会在启动时自动补建/迁移，`data/` 不会被镜像覆盖。若使用图形化方式，重新构建镜像后删除旧容器、按原端口/目录/环境变量重新创建即可。

### 12.9 常用命令

```bash
docker compose ps                 # 状态与健康检查
docker compose logs -f pc28       # 实时日志
docker compose restart pc28       # 重启
docker compose down               # 停止并删除容器（保留 ./data）
docker compose down -v            # 停止并删除命名卷（危险，仅在确认不需要数据时使用）
docker stats pc28-data-hub        # 资源占用
```

### 12.10 常见问题

- **构建时拉取 `node:24-bookworm-slim` 失败**：在宝塔 Docker 设置里配置镜像加速，或先 `docker pull node:24-bookworm-slim` 再构建。
- **容器不断重启**：`docker compose logs pc28`（图形化看容器日志）查看是否端口被占用、`data/` 无写权限，或 Node 镜像版本过低。
- **`SQLITE_CANTOPEN` / 数据库只读**：`chown -R 1000:1000 /www/wwwroot/pc28/data` 后重启容器。
- **健康检查 unhealthy 但网页可访问**：首次回补耗时可能超过 30 秒，等回补完成即可；不影响使用。
- **宝塔 Docker 管理器里改了端口不生效**：容器端口映射需要重建容器；同时改 `docker-compose.yml` 的 `ports` 和环境变量 `PORT`，例如 `8080:8080` + `PORT=8080`。
- **外网打不开但本机 curl 正常**：说明只绑定了 `127.0.0.1`，请在宝塔站点里配置反向代理（见 12.6），或在云服务器安全组放行对应端口（不建议直接暴露 3000）。
- **后台“数据库 → 备份”**：备份写在容器内 `/app/data/backups`，因为挂载到宿主机，直接在 `./data/backups` 就能看到。
---

## 13. Git 仓库与线上更新

### 13.1 需要准备的信息

把项目托管到 GitHub / Gitee / 自建 GitLab 都可以，开始前需要确认：

| 项目 | 说明 |
| --- | --- |
| 仓库地址 | HTTPS（`https://github.com/you/pc28-hub.git`）或 SSH（`git@github.com:you/pc28-hub.git`） |
| 分支 | 一般为 `main`（老仓库可能是 `master`） |
| 仓库可见性 | 公开仓库服务器可直接拉取；私有仓库需要部署密钥或访问令牌 |
| 线上目录 | 例如 `/www/wwwroot/pc28` |
| 运行方式 | systemd / PM2 / `nohup node server.js` / Docker，决定更新后如何重启 |
| 服务器 Git | 终端执行 `git --version`，没有则 `yum install -y git` 或 `apt install -y git` |

私有仓库推荐给服务器生成 **只读部署密钥**（Deploy Key），不要把个人账号密码写进脚本：

```bash
ssh-keygen -t ed25519 -C "pc28-deploy" -f ~/.ssh/pc28_deploy -N ""
cat ~/.ssh/pc28_deploy.pub
# 把输出的公钥添加到仓库：Settings → Deploy keys（只读即可）
```

> 如果所在网络访问 `github.com:443` 超时或 TLS 握手失败，可改走 GitHub 的 SSH 443 端口：
>
> ```bash
> git remote set-url origin ssh://git@ssh.github.com:443/用户名/仓库名.git
> ```
>
> 或在 `~/.ssh/config` 中配置 `Host github.com` → `HostName ssh.github.com`、`Port 443`。仓库 Deploy key 需要勾选 **Allow write access** 才能推送。

### 13.2 哪些文件必须排除

项目根目录已提供 `.gitignore`，以下内容**绝对不能提交**：

- `data/`：包含 `app.db`（用户密码哈希、SMTP 密码、会话）、`predictions.db`、开奖仓库与备份。提交等于把后台密码和邮箱授权码公开。
- `*.log`、`_tmp*`、`*.rar/*.zip`：日志与临时打包文件。
- `node_modules/`、`.env`：本项目零依赖，也不需要环境文件。

必须提交的代码与部署文件：

```text
server.js  package.json
lib/  assets/  index.html  login.html  register.html  maintenance.html  admin.html
Dockerfile  docker-compose.yml  .dockerignore  .gitignore  DEPLOY.md
```

提交前可自查：

```bash
git status --short          # 不应出现 data/、*.db、*.log
git check-ignore -v data/app.db
```

### 13.3 本地首次上传

```bash
cd 项目目录
git init
git add .
git commit -m "init: 52 数据中枢"
git branch -M main
git remote add origin <仓库地址>
git push -u origin main
```

如果仓库是空的但平台已生成 README，先 `git pull --rebase origin main` 再推送。

### 13.4 服务器首次拉取

**情况 A：线上目录还没有代码**

```bash
cd /www/wwwroot
git clone <仓库地址> pc28
cd pc28
mkdir -p data && chown -R 1000:1000 data   # Docker 方式；systemd 方式按运行用户 chown
```

**情况 B：线上已有运行中的项目（保留 data）**

```bash
cd /www/wwwroot/pc28
git init
git remote add origin <仓库地址>
git fetch origin
git checkout -f -b main origin/main
```

`data/` 已被 `.gitignore` 排除，`checkout` 不会删除也未跟踪它；但会覆盖服务器上手工改过的代码，更新前请确认没有直接改线上的文件。

### 13.5 日常更新流程

无论哪种运行方式，顺序都是：**备份数据 → 拉代码 → 重启 → 健康检查**。

```bash
cd /www/wwwroot/pc28

# 1. 停服务后备份，保证 SQLite 一致（也可先用后台“数据库 → 备份”）
systemctl stop pc28
tar czf /www/backup/pc28-data-$(date +%F-%H%M).tar.gz data/

# 2. 拉取更新（只允许快进，避免线上产生合并提交）
git pull --ff-only

# 3. 重启
systemctl start pc28
# PM2：pm2 restart pc28
# nohup：kill 旧进程后 nohup node server.js > _server.log 2>&1 &
# Docker：docker compose up -d --build

# 4. 验证
curl -fsS http://127.0.0.1:3000/api/health
```

Docker 方式不需要停服务做代码更新，但备份仍建议停容器：

```bash
docker compose stop
tar czf /www/backup/pc28-data-$(date +%F-%H%M).tar.gz data/
git pull --ff-only
docker compose up -d --build
curl -fsS http://127.0.0.1:3000/api/health
```

### 13.6 自动更新（可选）

最简单的定时拉取（每 10 分钟检查一次，有更新才重启）：

```bash
crontab -e
```

```cron
*/10 * * * * cd /www/wwwroot/pc28 && git fetch -q origin && git merge --ff-only @{u} >/dev/null 2>&1 && systemctl restart pc28 >> /var/log/pc28-deploy.log 2>&1
```

注意：

- 只在“线上不直接改代码”时启用自动更新，否则 `git pull` 会冲突。
- 自动重启会短暂中断页面，建议避开每天开奖高峰；SQLite 单实例，重启期间不要并行启动第二个进程。
- 更严谨的做法是用 GitHub/Gitee Webhook 触发脚本，或使用 CI 构建镜像后让服务器 `docker compose pull`。

### 13.7 常见问题

- **`Permission denied (publickey)`**：服务器没有加载部署密钥，`ssh -T git@github.com` 测试；或在 `~/.ssh/config` 指定 `IdentityFile ~/.ssh/pc28_deploy`。
- **`git pull` 提示本地修改会被覆盖**：说明线上改过代码。先 `git stash` 或 `git checkout -- <文件>` 放弃线上修改，再拉取。
- **拉取后页面仍是旧样式**：浏览器缓存了 `assets/app.js?v=`，强制刷新；同时确认 `index.html`/`admin.html` 里的版本号已随更新变化。
- **更新后 502**：多半是服务没起来，看 `journalctl -u pc28 -n 100`、`_server.log` 或 `docker compose logs pc28`。
- **误提交了 data/**：立即 `git rm -r --cached data` 并提交，然后**更换后台管理员密码与 SMTP 授权码**，历史记录里的旧文件仍可被读取。
- **`.git` 目录被外网访问**：不要把项目根目录直接作为静态站点根。若 Nginx 的 `root` 指向项目目录，务必加 `location ~ /\.git { deny all; }`；本项目正常部署时 Nginx 只做反向代理，不读取项目文件。
