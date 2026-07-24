# 使用自己的电脑作为服务器

## 第一步：启动服务

打开终端，执行：

```bash
cd /Users/didi/Desktop/bd-registration-server
npm start
```

看到以下输出表示成功：
```
========================================
BD登记系统后端服务已启动
========================================
服务地址: http://localhost:3002
...
```

---

## 第二步：获取你的内网 IP

在终端执行：

```bash
ifconfig | grep "inet " | grep -v 127.0.0.1
```

输出示例：
```
inet 192.168.1.100 netmask 0xffffff00 broadcast 192.168.1.255
```

你的内网 IP 就是 `192.168.1.100`（数字会不同，根据你实际看到的）

---

## 第三步：让同事访问

把以下地址发给同事：

```
http://你的内网IP:3002

例如：
http://192.168.1.100:3002
```

同事打开浏览器访问这个地址即可使用。

---

## 第四步：保持服务运行

### 方法 A：保持终端开启

服务启动后，终端窗口要保持打开，关闭终端服务就会停止。

### 方法 B：后台运行

让服务在后台运行，关闭终端也不会停止：

```bash
cd /Users/didi/Desktop/bd-registration-server
nohup node server.js > server.log 2>&1 &
```

查看日志：
```bash
tail -f /Users/didi/Desktop/bd-registration-server/server.log
```

停止服务：
```bash
ps aux | grep "node server.js"
kill 进程ID
```

### 方法 C：使用 PM2（推荐）

安装 PM2：
```bash
npm install -g pm2
```

启动服务：
```bash
cd /Users/didi/Desktop/bd-registration-server
pm2 start server.js --name bd-registration
```

查看状态：
```bash
pm2 status
```

查看日志：
```bash
pm2 logs bd-registration
```

停止服务：
```bash
pm2 stop bd-registration
```

重启服务：
```bash
pm2 restart bd-registration
```

---

## 快速启动命令

创建一个启动脚本 `start.sh`：

```bash
#!/bin/bash
cd /Users/didi/Desktop/bd-registration-server
echo "正在启动 BD 信息登记系统..."
pm2 start server.js --name bd-registration 2>/dev/null || pm2 restart bd-registration
echo "服务已启动！"
echo "本机访问: http://localhost:3002"
echo "内网访问: http://$(ifconfig | grep "inet " | grep -v 127.0.0.1 | head -1 | awk '{print $2}'):3002"
```

使用方法：
```bash
chmod +x start.sh
./start.sh
```

---

## 注意事项

1. **电脑要保持开机** - 电脑关机或休眠，服务就会停止
2. **终端要保持运行** - 如果没用 PM2，关闭终端服务会停止
3. **D-Chat 要保持登录** - 服务需要调用 Cooper API

---

## 测试是否成功

### 本机测试

打开浏览器访问：`http://localhost:3002`

### 同事测试

让同事在内网电脑上访问：`http://你的内网IP:3002`

如果同事访问不了，检查：
1. 你和同事是否在同一个内网
2. 你的电脑防火墙是否开放了 3002 端口

### Mac 防火墙设置

如果同事访问不了，可能是防火墙阻止了：

1. 打开「系统设置」→「网络」→「防火墙」
2. 点击「选项」
3. 确保 Node.js 被允许接收传入连接

或者临时关闭防火墙测试。

---

## 完整操作流程（推荐）

### 1. 安装 PM2（只需一次）

```bash
npm install -g pm2
```

### 2. 启动服务

```bash
cd /Users/didi/Desktop/bd-registration-server
pm2 start server.js --name bd-registration
```

### 3. 查看内网 IP

```bash
ifconfig | grep "inet " | grep -v 127.0.0.1
```

### 4. 发给同事

```
访问地址：http://192.168.1.100:3002
默认管理员密码：admin123
```

### 5. 每天上班启动（如果电脑重启过）

```bash
pm2 restart bd-registration
```

或设置开机自启：
```bash
pm2 startup
pm2 save
```

