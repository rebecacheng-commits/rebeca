// 一次性 OAuth 授权：让服务器以「你本人」的 Google 身份读取运营数据表。
//
// 用法：
//   1. 在 GCP「凭据」建一个 OAuth 客户端(类型：桌面应用 Desktop app)，下载它的 JSON，
//      改名为 google-oauth-client.json 放到项目根目录。
//   2. 终端跑：  node oauth-setup.js
//   3. 用【能在浏览器里打开这张表的 Google 账号】打开脚本打印的链接并同意授权。
//   4. 成功后生成 google-oauth.json（含 refresh_token）→ 重启 bd-server 即每日自动同步。
//
// 采用 loopback（http://127.0.0.1:随机端口）回调，桌面应用类型的 OAuth 客户端默认允许，无需预先注册。
const fs = require('fs');
const http = require('http');
const path = require('path');
const { URL } = require('url');
const { OAuth2Client } = require('google-auth-library');

const CLIENT_FILE = process.env.GOOGLE_OAUTH_CLIENT || path.join(__dirname, 'google-oauth-client.json');
const OUT_FILE = process.env.GOOGLE_OAUTH_PATH || path.join(__dirname, 'google-oauth.json');
const SCOPE = 'https://www.googleapis.com/auth/drive.readonly';

function loadClient() {
    if (!fs.existsSync(CLIENT_FILE)) {
        console.error('❌ 未找到 OAuth 客户端文件：' + CLIENT_FILE +
            '\n   请从 GCP「凭据」下载 OAuth 客户端(桌面应用) 的 JSON，改名 google-oauth-client.json 放到项目根目录。');
        process.exit(1);
    }
    const j = JSON.parse(fs.readFileSync(CLIENT_FILE, 'utf8'));
    const c = j.installed || j.web || j;
    if (!c.client_id || !c.client_secret) {
        console.error('❌ OAuth 客户端 JSON 里缺少 client_id / client_secret（确认下载的是「OAuth 客户端」而非「服务账号」）。');
        process.exit(1);
    }
    return { client_id: c.client_id, client_secret: c.client_secret };
}

(async () => {
    const { client_id, client_secret } = loadClient();

    const server = http.createServer();
    await new Promise(res => server.listen(0, '127.0.0.1', res));
    const port = server.address().port;
    const redirectUri = `http://127.0.0.1:${port}`;
    const oauth = new OAuth2Client({ clientId: client_id, clientSecret: client_secret, redirectUri });
    const authUrl = oauth.generateAuthUrl({ access_type: 'offline', prompt: 'consent', scope: [SCOPE] });

    console.log('\n=== 一次性授权 ===');
    console.log('用【能打开这张运营数据表的 Google 账号】在浏览器打开下面链接并点「允许」：\n');
    console.log(authUrl + '\n');
    console.log('（同意后浏览器会跳到本地页面，本脚本自动收到授权码并保存，无需手动复制）\n');

    const code = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('等待授权超时（5 分钟）')), 5 * 60 * 1000);
        server.on('request', (req, resp) => {
            const u = new URL(req.url, redirectUri);
            const code = u.searchParams.get('code');
            const err = u.searchParams.get('error');
            resp.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            resp.end('<html><body style="font-family:sans-serif;padding:40px;">'
                + '<h2>' + (code ? '✅ 授权成功，可关闭本页返回终端。' : ('❌ 授权失败：' + (err || '无 code'))) + '</h2></body></html>');
            clearTimeout(timer);
            if (code) resolve(code); else reject(new Error(err || 'no code'));
        });
    });
    server.close();

    // 用 Node 原生 fetch 直连 Google 换 token（避开 google-auth-library 走企业代理导致的证书错误）
    const body = new URLSearchParams({
        code, client_id, client_secret, redirect_uri: redirectUri, grant_type: 'authorization_code'
    });
    const resp = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body
    });
    const tokens = await resp.json().catch(() => ({}));
    if (!resp.ok) {
        console.error('❌ 换取 token 失败 HTTP ' + resp.status + '：' + (tokens.error_description || tokens.error || JSON.stringify(tokens)));
        process.exit(1);
    }
    if (!tokens.refresh_token) {
        console.error('❌ 未拿到 refresh_token。请撤销该应用授权后重试（脚本已带 prompt=consent 强制返回）。');
        process.exit(1);
    }
    fs.writeFileSync(OUT_FILE, JSON.stringify({ client_id, client_secret, refresh_token: tokens.refresh_token }, null, 2));
    console.log('✅ 已保存凭证到 ' + OUT_FILE + '（已在 .gitignore）。');
    console.log('   现在执行  pm2 restart bd-server  即可每日自动同步；或调用 POST /api/import/daily-ops-sync 立即拉一次。\n');
    process.exit(0);
})().catch(e => { console.error('❌ 授权失败：', e.message); process.exit(1); });
