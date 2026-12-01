# VPS 部署：Node + systemd + 系统 Nginx

线上环境（2026-12 起）：`https://race.8201128.xyz`，Debian 12，Cloudflare 灰色云直连。

```text
浏览器 ──HTTPS/WSS──▶ Nginx :443 ──HTTP/WS──▶ Node 127.0.0.1:5173 ──▶ /var/lib/race/users.sqlite
                     (证书、日志)            (systemd 管理的 race 服务)
```

同一份代码还以 Docker 方式部署在另一台服务器上（`https://race2.8201128.xyz`，做法见根目录
`DEPLOYMENT.md`）。两边各有一份独立的用户数据库：账号、排行榜、房间互不相通。

| 文件 | 装到服务器的位置 | 作用 |
| --- | --- | --- |
| `systemd/race.service` | `/etc/systemd/system/race.service` | 用 `race` 用户运行 Node，开机自启、崩溃自动重启 |
| `nginx/race.8201128.xyz.conf` | `/etc/nginx/sites-available/`（软链到 `sites-enabled/`） | HTTPS + WebSocket 反向代理 |
| `git/post-receive` | `/opt/race/repo.git/hooks/post-receive` | `git push` 后自动检出、装依赖、重启、健康检查 |

服务器目录：

```text
/opt/race/repo.git     裸仓库，本地 git push 的目标
/opt/race/app          当前运行的代码（钩子检出），root 所有
/opt/race/DEPLOYED     当前线上的提交号
/var/lib/race/         数据库 users.sqlite（race 用户可写）
/etc/race/race.env     ADMIN_KEY（root:race 0640，不进 git）
```

为什么不用 Docker：这台 VPS 只有 1 GB 内存，还跑着其他服务；项目运行时只依赖 `ws` 一个包，
直接用 Node 运行更省资源，systemd 本身就能负责自启、重启和日志。

## 日常发布

本地（Windows PowerShell 或 Git Bash 都可以）：

```bash
git push origin master   # 推到 GitHub（备份 / 协作）
git push de master       # 推到服务器 = 发布 race.8201128.xyz
```

`git push de master` 的输出里会看到服务器钩子打印的 `remote: --> ...`：
检出代码 → 依赖有变化才 `npm ci` → 重启服务 → `/healthz` 检查。
健康检查失败会自动切回上一个版本，push 命令以失败结束。

重启会清空正在进行的房间和比赛（它们只在内存里）；已结算的用户资料在数据库里，不受影响。
race2 那台需要另外更新（`DEPLOYMENT.md` 第 3 节）。联机协议升级时两台要分别发布，
各自的页面只连各自的服务端，互不影响。

注意：`git push` 只更新代码。如果改动了 `deploy/` 里的配置，要在服务器上手动重新安装对应文件：

```bash
# 钩子（git/post-receive）
git --git-dir=/opt/race/repo.git show master:deploy/git/post-receive > /opt/race/repo.git/hooks/post-receive
# systemd 单元（systemd/race.service）
cp /opt/race/app/deploy/systemd/race.service /etc/systemd/system/ && systemctl daemon-reload && systemctl restart race
# Nginx 站点（nginx/race.8201128.xyz.conf）
cp /opt/race/app/deploy/nginx/race.8201128.xyz.conf /etc/nginx/sites-available/ && nginx -t && systemctl reload nginx
```

回滚到某个旧版本：

```bash
git push -f de <旧提交号>:master
```

`de` 远程只需添加一次（`gamesvps` 是 `~/.ssh/config` 里的主机别名）：

```bash
git remote add de gamesvps:/opt/race/repo.git
```

## 常用运维命令（服务器上）

```bash
systemctl status race                  # 运行状态
journalctl -u race -f                  # 实时日志（每 60 秒一条聚合指标）
systemctl restart race                 # 重启
cat /opt/race/DEPLOYED                 # 线上版本
tail -f /var/log/nginx/race.access.log
nginx -t && systemctl reload nginx     # 修改 Nginx 配置后：先检查语法，再平滑重载
```

备份数据库（服务运行中也可以，`.backup` 会拿到一致的快照）：

```bash
sqlite3 /var/lib/race/users.sqlite ".backup '/root/race-backup-$(date +%F).sqlite'"
```

## 从零搭建（新服务器）

以下命令都以 root 在服务器上执行。

### 1. 安装 Node 24、git、sqlite3

项目用到 `node:sqlite`，需要 Node 22.13 以上。Debian 12 自带的 Node 是 18，改用 NodeSource 的 apt 源
（以后 `apt upgrade` 会一起更新）：

```bash
apt-get update && apt-get install -y ca-certificates curl gnupg git sqlite3
install -d -m 0755 /etc/apt/keyrings
curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg
echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_24.x nodistro main" > /etc/apt/sources.list.d/nodesource.list
apt-get update && apt-get install -y nodejs
node -v
```

### 2. 用户、目录、密钥

```bash
useradd --system --home-dir /var/lib/race --no-create-home --shell /usr/sbin/nologin race
install -d -m 0755 /opt/race
install -d -m 0750 -o root -g race /etc/race
cat > /etc/race/race.env <<EOF
ADMIN_KEY=$(openssl rand -hex 24)
EOF
chown root:race /etc/race/race.env && chmod 0640 /etc/race/race.env
```

`ADMIN_KEY` 是管理后台的登录密钥（至少 16 个字符）。留空则关闭后台。

### 3. 裸仓库和发布钩子

```bash
git init --bare -b master /opt/race/repo.git
```

本地添加远程并第一次推送（第一次会上传完整历史，之后只传改动）：

```bash
git remote add de gamesvps:/opt/race/repo.git
git push de master
```

服务器上从刚推上来的提交里安装钩子，然后手动跑一次（检出代码 + 装依赖）：

```bash
git --git-dir=/opt/race/repo.git show master:deploy/git/post-receive > /opt/race/repo.git/hooks/post-receive
chmod +x /opt/race/repo.git/hooks/post-receive
echo "0 $(git --git-dir=/opt/race/repo.git rev-parse master) refs/heads/master" | /opt/race/repo.git/hooks/post-receive
```

### 4. systemd 服务

```bash
cp /opt/race/app/deploy/systemd/race.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now race
curl -s http://127.0.0.1:5173/healthz
```

### 5. 证书（acme.sh，HTTP-01 webroot）

前提：Cloudflare 里 `race` 的 A 记录已指向本机且为**灰色云（仅 DNS）**，
并启用了兜底站点（它在 80 端口为所有域名提供 `/var/www/letsencrypt` 验证目录）。

```bash
~/.acme.sh/acme.sh --issue -d race.8201128.xyz -w /var/www/letsencrypt --keylength ec-256 --server letsencrypt
install -d -m 0700 /etc/nginx/ssl/race.8201128.xyz
~/.acme.sh/acme.sh --install-cert -d race.8201128.xyz --ecc \
  --fullchain-file /etc/nginx/ssl/race.8201128.xyz/fullchain.pem \
  --key-file       /etc/nginx/ssl/race.8201128.xyz/privkey.pem \
  --reloadcmd      "systemctl reload nginx"
```

acme.sh 的定时任务每 60 天自动续期，续期后复制证书并执行 reloadcmd。

为什么用灰色云：这台 VPS 走的是对国内优化的线路，Cloudflare 免费版在中国大陆没有节点，
开橙色云会让国内访客先绕到海外 Cloudflare 节点，线路优势就没了。

### 6. 启用 Nginx 站点

```bash
cp /opt/race/app/deploy/nginx/race.8201128.xyz.conf /etc/nginx/sites-available/
ln -s /etc/nginx/sites-available/race.8201128.xyz.conf /etc/nginx/sites-enabled/
nginx -t && systemctl reload nginx
```

验证：

```bash
curl -sI https://race.8201128.xyz/ | head -1                          # HTTP/2 200
curl -s https://race.8201128.xyz/healthz
curl -s -o /dev/null -w "%{http_code}\n" --http1.1 \
  -H "Origin: https://race.8201128.xyz" \
  -H "Connection: Upgrade" -H "Upgrade: websocket" \
  -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" \
  https://race.8201128.xyz/ws                                         # 101 = WebSocket 握手成功
```

WebSocket 只接受同源连接（`Origin` 必须和访问的域名一致），所以测试命令里要带上 `Origin`。
