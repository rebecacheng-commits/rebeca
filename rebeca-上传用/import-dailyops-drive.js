// 每日运营数据自动拉取：用 Google 服务账号从 Drive 下载 Target_daily_tracker xlsx，
// 交给 import-dailyops.js 解析并覆盖式写 leads.dailyOps。
//
// 认证优先级：OAuth 用户身份（google-oauth.json）> 服务账号（google-sa-key.json）。
// DiDi Workspace 禁止把文件共享给域外地址（服务账号邮箱恒为域外），故默认走 OAuth：
// 服务器以「你本人」身份读表——你已有访问权，无需共享给任何外部账号。
//
// 前置（一次性）：
//   1. GCP「凭据」建一个 OAuth 客户端(桌面应用)，下载 JSON 改名 google-oauth-client.json 放项目根目录。
//   2. 跑 `node oauth-setup.js`，用【能打开这张表的 Google 账号】在浏览器同意授权 → 生成 google-oauth.json。
//   3. 文件 ID 默认取下方 TRACKER_FILE_ID，可用环境变量 TRACKER_FILE_ID 覆盖。
//   （google-oauth*.json / google-sa-key.json 均在 .gitignore，绝不入库，代码只用于本地认证。）
//
// 说明：该表是「上传的 .xlsx」(非 Google 原生 Sheet)，用 Drive files.get?alt=media 直接下载二进制。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { importDailyOps } = require('./import-dailyops');

const TRACKER_FILE_ID = process.env.TRACKER_FILE_ID || '13HvRkZSUqHcqJisuZ0gEeRi977RbCYoh';
const OAUTH_PATH = process.env.GOOGLE_OAUTH_PATH || path.join(__dirname, 'google-oauth.json');
const SA_KEY_PATH = process.env.GOOGLE_SA_KEY_PATH || path.join(__dirname, 'google-sa-key.json');
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';

// 用 refresh_token 换 access_token —— 走 Node 原生 fetch（直连 Google 正规证书），
// 不用 google-auth-library：其 gaxios 会自动走企业代理(MITM)，导致 "unable to verify the first certificate"。
async function refreshAccessToken(cfg) {
    const body = new URLSearchParams({
        client_id: cfg.client_id, client_secret: cfg.client_secret,
        refresh_token: cfg.refresh_token, grant_type: 'refresh_token'
    });
    const resp = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body
    });
    const j = await resp.json().catch(() => ({}));
    if (!resp.ok || !j.access_token) {
        throw new Error('OAuth 刷新令牌失败 HTTP ' + resp.status + '：' + (j.error_description || j.error || '') + '（refresh_token 可能已失效，请重跑 node oauth-setup.js）');
    }
    return j.access_token;
}

// 取访问令牌：优先 OAuth 用户凭证，回退服务账号
async function getAccessToken() {
    // 1) OAuth 用户身份（推荐，绕过域外共享限制）
    if (fs.existsSync(OAUTH_PATH)) {
        const cfg = JSON.parse(fs.readFileSync(OAUTH_PATH, 'utf8'));
        return await refreshAccessToken(cfg);
    }
    // 2) 服务账号（若域策略允许共享给 client_email）
    if (fs.existsSync(SA_KEY_PATH)) {
        const { GoogleAuth } = require('google-auth-library');
        const auth = new GoogleAuth({ keyFile: SA_KEY_PATH, scopes: [DRIVE_SCOPE] });
        const client = await auth.getClient();
        const { token } = await client.getAccessToken();
        if (!token) throw new Error('获取服务账号访问令牌失败');
        return token;
    }
    const err = new Error('未找到 Google 凭证：请先跑 `node oauth-setup.js` 生成 google-oauth.json（或放置 google-sa-key.json）');
    err.code = 'NO_CREDENTIALS';
    throw err;
}

// 下载 Drive 文件到临时路径，返回该路径
async function downloadTrackerXlsx() {
    const token = await getAccessToken();
    const url = `https://www.googleapis.com/drive/v3/files/${TRACKER_FILE_ID}?alt=media&supportsAllDrives=true`;
    const resp = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
    if (!resp.ok) {
        const body = await resp.text().catch(() => '');
        throw new Error(`Drive 下载失败 HTTP ${resp.status}：${body.slice(0, 300)}（确认文件已共享给服务账号 client_email，且文件 ID 正确）`);
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    const tmp = path.join(os.tmpdir(), `dailyops_tracker_${Date.now()}.xlsx`);
    fs.writeFileSync(tmp, buf);
    return tmp;
}

// 拉取 + 导入（一站式）。缺密钥/下载失败均返回 {ok:false, error}，不抛给调度器。
async function syncDailyOpsFromDrive() {
    let tmp = null;
    try {
        tmp = await downloadTrackerXlsx();
        const r = await importDailyOps(tmp);
        console.log(`✅ 每日运营数据同步：解析 ${r.total} 个 Vendor，命中 ${r.matched}，未匹配 ${r.unmatched}（${r.dateFrom}→${r.dateTo}，${r.days} 天）`);
        return { ok: true, ...r };
    } catch (e) {
        if (e.code === 'NO_CREDENTIALS') console.warn('⚠️ 每日运营数据同步跳过：' + e.message);
        else console.warn('⚠️ 每日运营数据同步失败：' + e.message);
        return { ok: false, error: e.message, code: e.code || null };
    } finally {
        if (tmp) { try { fs.unlinkSync(tmp); } catch (e) { /* 已清理 */ } }
    }
}

module.exports = { syncDailyOpsFromDrive, downloadTrackerXlsx, TRACKER_FILE_ID, SA_KEY_PATH };
