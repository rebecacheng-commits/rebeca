# BD信息登记系统 - 内网部署详细指南

## 一、准备工作

### 1.1 确认内网服务器信息

你需要知道：
- 内网服务器的 IP 地址（例如：`192.168.1.100`）
- 服务器的操作系统（Linux 或 Windows）
- 登录服务器的账号密码

### 1.2 确认服务器环境

登录到内网服务器，检查是否已安装：

**Linux 系统：**
```bash
# 检查 Node.js
node -v

# 检查 npm
npm -v
```

**如果没有安装 Node.js：**

Ubuntu/Debian：
```bash
sudo apt update
sudo apt install nodejs npm
```

CentOS/RHEL：
```bash
sudo yum install nodejs npm
```

或使用 nvm 安装（推荐）：
```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.39.0/install.sh | bash
source ~/.bashrc
nvm install 18
nvm use 18
```

---

## 二、上传项目到服务器

### 方式 A：使用 SCP 上传（Linux/Mac）

在你的本地电脑上执行：

```bash
# 将整个项目文件夹上传到服务器
# 替换下面的用户名和服务器IP
scp -r /Users/didi/Desktop/bd-registration-server 用户名@服务器IP:/home/用户名/

# 例如：
scp -r /Users/didi/Desktop/bd-registration-server zhangsan@192.168.1.100:/home/zhangsan/
```

### 方式 B：使用 FTP 工具上传（Windows）

1. 下载 FileZilla 或其他 FTP 工具
2. 连接到内网服务器
3. 将 `bd-registration-server` 文件夹拖拽上传

### 方式 C：使用企业内部工具

如果公司有内部文件传输工具（如企业网盘、内部 Git），可以使用它们上传。

---

## 三、登录服务器并配置

### 3.1 登录服务器

```bash
# SSH 登录（替换为你的用户名和IP）
ssh 用户名@服务器IP

# 例如：
ssh zhangsan@192.168.1.100
```

### 3.2 进入项目目录

```bash
cd /home/用户名/bd-registration-server

# 例如：
cd /home/zhangsan/bd-registration-server
```

### 3.3 安装依赖

```bash
npm install
```

### 3.4 配置 dws CLI 路径

编辑 `server.js` 文件，找到这一行：

```javascript
const DWS_PATH = process.env.DWS_PATH || '/Users/didi/.SmartWork/skills/smartwork-cli/smartwork-shared/assets/dws-macos.sh';
```

**修改为服务器上的实际路径：**

如果你在服务器上安装了 dws CLI：
```javascript
const DWS_PATH = '/usr/local/bin/dws';  // 或 dws 实际安装路径
```

如果服务器上没有 dws CLI，需要先安装（见下方说明）。

---

## 四、在服务器上安装 dws CLI

### 4.1 下载 dws CLI

**方式 A：从你的 Mac 复制**

dws CLI 是一个可执行文件，你可以从你的 Mac 复制到服务器：

```bash
# 在你的 Mac 上执行
scp /Users/didi/.SmartWork/skills/smartwork-cli/smartwork-shared/assets/dws-darwin-arm64 用户名@服务器IP:/home/用户名/

# 然后登录服务器，添加执行权限
ssh 用户名@服务器IP
chmod +x /home/用户名/dws-darwin-arm64
```

**方式 B：直接下载**

如果有下载链接，在服务器上执行：
```bash
wget https://下载链接/dws-linux-amd64 -O dws
chmod +x dws
sudo mv dws /usr/local/bin/
```

### 4.2 验证 dws 安装

```bash
dws --version
```

### 4.3 配置 D-Chat 登录

**重要：** dws CLI 需要 D-Chat 的登录凭证。

在服务器上，你需要：
1. 登录 D-Chat 网页版获取认证信息
2. 或配置认证 Token

如果服务器无法访问 D-Chat，需要配置代理或使用其他方式。

---

## 五、启动服务

### 5.1 前台启动（测试用）

```bash
cd /home/用户名/bd-registration-server
node server.js
```

看到以下输出表示成功：
```
========================================
BD登记系统后端服务已启动
========================================
服务地址: http://localhost:3002
...
```

### 5.2 后台启动（推荐）

```bash
# 使用 nohup 后台运行
nohup node server.js > output.log 2>&1 &

# 查看日志
tail -f output.log

# 查看进程
ps aux | grep node
```

### 5.3 使用 PM2 管理（生产环境推荐）

```bash
# 安装 PM2
npm install -g pm2

# 启动服务
pm2 start server.js --name bd-registration

# 查看状态
pm2 status

# 查看日志
pm2 logs bd-registration

# 设置开机自启
pm2 startup
pm2 save
```

---

## 六、验证服务

### 6.1 在服务器上测试

```bash
curl http://localhost:3002/api/health
```

应该返回：
```json
{"ok":true,"message":"服务运行正常"}
```

### 6.2 在其他电脑上测试

在同一内网的其他电脑上，打开浏览器访问：

```
http://服务器IP:3002

例如：
http://192.168.1.100:3002
```

---

## 七、常见问题

### 7.1 端口被占用

```bash
# 查看端口占用
netstat -tlnp | grep 3002

# 或
lsof -i :3002

# 杀掉占用进程
kill -9 进程ID
```

或修改 `server.js` 中的端口：
```javascript
const PORT = 3001;  // 改为其他端口
```

### 7.2 无法访问服务

检查防火墙：
```bash
# CentOS/RHEL
sudo firewall-cmd --add-port=3002/tcp --permanent
sudo firewall-cmd --reload

# Ubuntu/Debian
sudo ufw allow 3002/tcp
sudo ufw reload
```

### 7.3 dws CLI 认证失败

确保服务器上已配置 D-Chat 认证：
```bash
# 检查 dws 配置
dws --version
```

如果认证失败，需要：
1. 在服务器上登录 D-Chat 网页版
2. 或配置认证 Token

### 7.4 服务自动停止

使用 PM2 管理进程：
```bash
pm2 start server.js --name bd-registration
pm2 startup
pm2 save
```

---

## 八、快速部署脚本

创建一个部署脚本 `deploy.sh`：

```bash
#!/bin/bash

echo "=== BD信息登记系统部署脚本 ==="

# 1. 安装依赖
echo "安装依赖..."
npm install

# 2. 检查端口
echo "检查端口 3002..."
if netstat -tlnp | grep -q :3002; then
    echo "端口 3002 已被占用，请先停止其他服务"
    exit 1
fi

# 3. 启动服务
echo "启动服务..."
pm2 start server.js --name bd-registration

# 4. 设置开机自启
pm2 startup
pm2 save

echo "=== 部署完成 ==="
echo "访问地址: http://$(hostname -I | awk '{print $1}'):3002"
```

使用方法：
```bash
chmod +x deploy.sh
./deploy.sh
```

---

## 九、团队成员使用

部署完成后，告诉团队成员：

1. 打开浏览器
2. 访问 `http://服务器IP:3002`（如 `http://192.168.1.100:3002`）
3. 开始登记信息

首次下载需要输入管理员密码：`admin123`

---

## 十、后续维护

### 更新代码

```bash
# 停止服务
pm2 stop bd-registration

# 更新文件（重新上传或修改）
# ...

# 重启服务
pm2 start bd-registration
```

### 查看日志

```bash
pm2 logs bd-registration
```

### 备份数据

数据存储在 Cooper 表格，无需手动备份。如需本地备份：
```bash
curl http://localhost:3002/api/download/csv -o backup.csv
```

