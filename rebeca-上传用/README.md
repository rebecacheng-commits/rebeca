# BD信息登记系统

多端协同的 BD 信息登记系统，数据存储在 Cooper 表格中。

## 架构

```
浏览器 (HTML前端)  ←→  Node.js 后端  ←→  Cooper 表格 (数据库)
```

## 文件结构

```
bd-registration-server/
├── package.json          # Node.js 项目配置
├── server.js             # 后端服务
├── public/
│   └── index.html        # 前端页面
└── README.md             # 本文件
```

## 部署步骤

### 1. 环境要求

- Node.js 14+ 
- D-Chat 客户端已登录（用于 Cooper API 认证）

### 2. 安装依赖

```bash
cd bd-registration-server
npm install
```

### 3. 配置

编辑 `server.js` 中的配置：

```javascript
const PORT = process.env.PORT || 3002;           // 服务端口
const SHEET_ID = '2208213529754';                // Cooper 表格 ID
const DWS_PATH = '/path/to/dws-macos.sh';        // dws CLI 路径
```

或使用环境变量：

```bash
export PORT=3002
export DWS_PATH=/path/to/dws-macos.sh
node server.js
```

### 4. 启动服务

```bash
npm start
```

服务启动后访问：`http://localhost:3002`

### 5. 内网部署

将项目部署到内网服务器，修改 `public/index.html` 中的 API 地址（如果需要）。

其他用户通过内网 IP 访问，例如：`http://192.168.1.100:3002`

## 功能

- ✅ BD 信息登记（VM姓名、公司、联系人、电话、邮箱等）
- ✅ 数据存储在 Cooper 表格（多人实时同步）
- ✅ 重复登记检测
- ✅ 管理员密码保护（下载需要密码）
- ✅ 密码修改功能
- ✅ CSV/Excel 导出
- ✅ 多语言支持（中/英/西）

## Cooper 表格

表格地址：https://cooper.didichuxing.com/docs2/sheet/2208213529754

表格字段：
- 序号
- VM姓名
- 公司名称
- 联系人姓名
- 联系人电话
- WhatsApp
- 联系人邮箱
- 计划运营城市
- 计划运营区域
- 登记时间
- 是否已修改

## 默认密码

首次使用默认密码：`admin123`

建议首次登录后立即修改密码。

## 故障排查

### 1. 无法获取数据

检查 D-Chat 客户端是否已登录，dws CLI 是否可用：

```bash
bash /path/to/dws-macos.sh --version
```

### 2. 端口被占用

修改 `server.js` 中的 `PORT` 或使用环境变量：

```bash
PORT=3001 node server.js
```

### 3. 权限问题

确保运行服务的用户有 Cooper 表格的读写权限。

## API 接口

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | /api/records | 获取所有记录 |
| POST | /api/records | 添加新记录 |
| POST | /api/check-duplicate | 检查重复 |
| GET | /api/stats | 获取统计 |
| GET | /api/download/csv | 下载 CSV |
| GET | /api/download/excel | 下载 Excel |
| GET | /api/health | 健康检查 |

## 更新字段

如需添加新字段：

1. 在 Cooper 表格中添加新列
2. 修改 `server.js` 中的字段映射
3. 修改 `public/index.html` 中的表单和表格

