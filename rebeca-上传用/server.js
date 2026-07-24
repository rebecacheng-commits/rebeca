const express = require('express');
const fs = require('fs');
const crypto = require('crypto');
const cors = require('cors');
const bodyParser = require('body-parser');
const path = require('path');
const dns = require('dns').promises;
const sqlite3 = require('sqlite3').verbose();
const ExcelJS = require('exceljs');
const multer = require('multer');
const upload = multer({ dest: '/tmp/bd-import/' });
const { syncDailyOpsFromDrive } = require('./import-dailyops-drive');



const app = express();
const PORT = 3002;
// 政策文档线上站点（文件审核「查看政策文档」指向此处，前端 POLICY_LINKS 同步）
const POLICY_SITE_URL = 'https://didi-alianza-politica.netlify.app/';
const DWS_PATH = process.env.DWS_PATH || '/Users/didi/.SmartWork/skills/smartwork-cli/smartwork-shared/assets/dws-unix.sh';

// ==================== Team & DChat Notification Config ====================
const TEAM = {
  vm: [
    { name: 'Francisco Franco Martinez', uid: '648020' },
    { name: 'Esteban Alcocer Ávila', uid: '655664' },
    { name: 'Julio César Villafranco Pérez', uid: '652016' },
    { name: 'Chris Ruiz Salazar', uid: '713490' },
    { name: 'Roberto Reyes Camacho', uid: '648196' },
    { name: 'Jesús García Zapata', uid: '670854' }
  ],
  rm: [
    { name: 'Cristian Castro Rubio', uid: '686036' },
    { name: 'Ricardo Cano Mendiola', uid: '674578' },
    { name: 'Alan González Rodríguez', uid: '694026' },
    { name: 'Ramsés González López', uid: '718954' },
    { name: 'Tania Cruz Ruiz', uid: '648192' },
    { name: 'Miguel Arriola Reséndiz', uid: '648190' }
  ],
  ops: [
    { name: 'Andrea Arciniega', uid: '693992' }
  ],
  leader: [
    { name: 'Fernando Gonzalez Ronquillo', uid: '696566' }
  ]
};

// 换区申请审批：Fernando 审批（DChat 纯文本无按钮 → 让他在 DChat 回复「同意/拒绝 + 编号」，服务器轮询其 DM 识别）
// vchannel = 机器人与 Fernando 的 1:1 会话 id（dws user info 查得，稳定）
// 支持联调重定向：设 ZONE_TEST_UID / ZONE_TEST_VCHANNEL 可把审批 + 下游通知全指向某人（自测用，正式运行不设即为真实路由）
const ZONE_APPROVER = { name: 'Fernando Gonzalez Ronquillo', uid: process.env.ZONE_TEST_UID || '696566', vchannel: process.env.ZONE_TEST_VCHANNEL || '2847571907879158' };
// 同意后通知：leiyuyang 雷雨阳(687916) + Rebeca Cheng(663002) 同时收到；测试模式下仅发测试人
const ZONE_SCHEDULE_NOTIFY_UIDS = process.env.ZONE_TEST_UID ? [process.env.ZONE_TEST_UID] : ['687916', '663002'];
const ZONE_TEST_REDIRECT = process.env.ZONE_TEST_UID || null;           // 若设置，拒绝时的 RM/VM 通知也重定向到该 uid

// DChat notification cooldown (same record + node, 5 min no repeat)
const notifyLog = new Map();
function canNotify(id, node) {
  const key = id + '-' + node;
  const last = notifyLog.get(key) || 0;
  if (Date.now() - last < 5 * 60 * 1000) return false;
  notifyLog.set(key, Date.now());
  return true;
}

// Clean old entries every hour
setInterval(() => {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const [k, v] of notifyLog) { if (v < cutoff) notifyLog.delete(k); }
}, 60 * 60 * 1000);


// 注：原 Layer1 IP 白名单已移除——Cloudflare 隧道下 cloudflared 从本机转发，所有请求源 IP 均为
// 127.0.0.1，按 socket IP 无法区分来源（VPN/公网都放行），故白名单形同虚设。改由密码门禁 + 图形验证码兜底。

app.use(cors());
app.use(bodyParser.json());

// ==================== 门禁 Layer 2：全站密码 ====================
const gateSessions = {};                                            // { token: expiresTs }
const GATE_DURATION = 8 * 60 * 60 * 1000;                           // 8 小时
// 门禁密码：优先环境变量 GATE_PASSWORD_HASH；未设时回退固定 hash（明文向负责人索取）
const GATE_HASH = process.env.GATE_PASSWORD_HASH || '14962a09cc3c6d3465f6586625010e2ee7922b031000153042029d00a08cc874';
// Cloudflare Turnstile（海外无感人机校验）：配置了 secret 即启用；未配置时自动回退到本地矢量验证码，登录不受影响
const TURNSTILE_SECRET = process.env.TURNSTILE_SECRET || '';
const TURNSTILE_SITEKEY = process.env.TURNSTILE_SITEKEY || '';
const GATE_SKIP = new Set(['/api/gate/login', '/api/gate/captcha', '/api/gate/config', '/api/health']); // 无需 token 即可访问
function parseCookies(req) { const h = req.headers.cookie || ''; const o = {}; h.split(';').forEach(p => { const i = p.indexOf('='); if (i > 0) o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); }); return o; }
function gateValid(token) { if (!token) return false; const e = gateSessions[token]; if (!e) return false; if (e < Date.now()) { delete gateSessions[token]; return false; } return true; }
setInterval(() => { const now = Date.now(); for (const t in gateSessions) if (gateSessions[t] < now) delete gateSessions[t]; }, 60 * 60 * 1000);

// ---- 图形验证码（防机器/暴力攻击）：服务端生成 SVG + 一次性答案，5 分钟有效 ----
const captchaStore = new Map();                                     // id -> { text, expires }
const CAPTCHA_TTL = 5 * 60 * 1000;
setInterval(() => { const now = Date.now(); for (const [k, v] of captchaStore) if (v.expires < now) captchaStore.delete(k); }, 5 * 60 * 1000);
function randCaptchaText(n = 4) { const cs = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; let s = ''; for (let i = 0; i < n; i++) s += cs[Math.floor(Math.random() * cs.length)]; return s; }
// 矢量笔画字形：每字符在 0..1 归一化框内以折线描述（y 向下），渲染为 <path> 描边。
// 关键安全点：验证码字符**不以 <text> 文本节点存在**，答案无法被 grep/DOM 直接提取。
const CAPTCHA_GLYPHS = {
    A: [[[0,1],[.5,0],[1,1]],[[.25,.6],[.75,.6]]],
    B: [[[0,0],[0,1]],[[0,0],[.6,0],[.85,.25],[.6,.5],[0,.5]],[[0,.5],[.7,.5],[.95,.75],[.7,1],[0,1]]],
    C: [[[1,.2],[.7,0],[.3,0],[0,.3],[0,.7],[.3,1],[.7,1],[1,.8]]],
    D: [[[0,0],[0,1]],[[0,0],[.5,0],[.9,.3],[.9,.7],[.5,1],[0,1]]],
    E: [[[1,0],[0,0],[0,1],[1,1]],[[0,.5],[.7,.5]]],
    F: [[[1,0],[0,0],[0,1]],[[0,.5],[.7,.5]]],
    G: [[[1,.2],[.7,0],[.3,0],[0,.3],[0,.7],[.3,1],[.7,1],[1,.7],[1,.55],[.6,.55]]],
    H: [[[0,0],[0,1]],[[1,0],[1,1]],[[0,.5],[1,.5]]],
    J: [[[1,0],[1,.8],[.7,1],[.3,1],[0,.8]]],
    K: [[[0,0],[0,1]],[[1,0],[0,.5],[1,1]]],
    M: [[[0,1],[0,0],[.5,.5],[1,0],[1,1]]],
    N: [[[0,1],[0,0],[1,1],[1,0]]],
    P: [[[0,1],[0,0],[.7,0],[.9,.25],[.7,.5],[0,.5]]],
    Q: [[[.7,0],[.3,0],[0,.3],[0,.7],[.3,1],[.7,1],[1,.7],[1,.3],[.7,0]],[[.6,.7],[1,1]]],
    R: [[[0,1],[0,0],[.7,0],[.9,.25],[.7,.5],[0,.5]],[[.4,.5],[1,1]]],
    S: [[[1,.2],[.7,0],[.3,0],[0,.2],[.3,.5],[.7,.5],[1,.8],[.7,1],[.3,1],[0,.8]]],
    T: [[[0,0],[1,0]],[[.5,0],[.5,1]]],
    U: [[[0,0],[0,.7],[.3,1],[.7,1],[1,.7],[1,0]]],
    V: [[[0,0],[.5,1],[1,0]]],
    W: [[[0,0],[.25,1],[.5,.4],[.75,1],[1,0]]],
    X: [[[0,0],[1,1]],[[1,0],[0,1]]],
    Y: [[[0,0],[.5,.5],[1,0]],[[.5,.5],[.5,1]]],
    Z: [[[0,0],[1,0],[0,1],[1,1]]],
    '2': [[[0,.2],[.3,0],[.7,0],[1,.25],[.9,.55],[0,1],[1,1]]],
    '3': [[[0,.2],[.3,0],[.7,0],[1,.25],[.5,.5],[1,.75],[.7,1],[.3,1],[0,.8]]],
    '4': [[[.7,1],[.7,0],[0,.65],[1,.65]]],
    '5': [[[1,0],[0,0],[0,.45],[.6,.4],[1,.6],[1,.8],[.7,1],[.3,1],[0,.8]]],
    '6': [[[.9,.1],[.5,0],[.2,.25],[0,.65],[.3,1],[.7,1],[1,.7],[.75,.45],[.35,.45],[.1,.6]]],
    '7': [[[0,0],[1,0],[.4,1]]],
    '8': [[[.5,.5],[.2,.3],[.35,.05],[.65,.05],[.8,.3],[.5,.5],[.2,.75],[.35,1],[.65,1],[.8,.75],[.5,.5]]],
    '9': [[[.9,.35],[.65,.55],[.3,.5],[.1,.25],[.4,.02],[.75,.1],[1,.4],[.85,.85],[.4,1],[.15,.9]]]
};
function generateCaptchaSvg(text) {
    const W = 130, H = 44, colors = ['#2563EB', '#D92D20', '#039855', '#7A5AF8', '#DD2590', '#B54708'];
    const rc = () => colors[Math.floor(Math.random() * colors.length)];
    let p = `<rect width="${W}" height="${H}" fill="#F2F4F7" rx="8"/>`;
    for (let i = 0; i < 4; i++) p += `<line x1="${(Math.random() * W).toFixed(1)}" y1="${(Math.random() * H).toFixed(1)}" x2="${(Math.random() * W).toFixed(1)}" y2="${(Math.random() * H).toFixed(1)}" stroke="${rc()}" stroke-width="1" opacity="0.4"/>`;
    for (let i = 0; i < 20; i++) p += `<circle cx="${(Math.random() * W).toFixed(1)}" cy="${(Math.random() * H).toFixed(1)}" r="${(Math.random() * 1.5 + 0.5).toFixed(1)}" fill="${rc()}" opacity="0.35"/>`;
    const step = W / (text.length + 1), gw = step * 0.6, gh = H * 0.52;
    for (let i = 0; i < text.length; i++) {
        const cx = step * (i + 1), cy = H / 2;                       // 字心
        const rad = (Math.random() * 40 - 20) * Math.PI / 180, cos = Math.cos(rad), sin = Math.sin(rad);
        const jx = Math.random() * 4 - 2, jy = Math.random() * 4 - 2;// 每字随机位移，进一步干扰
        const glyph = CAPTCHA_GLYPHS[text[i]] || [[[0,0],[1,1]]];
        // 归一化坐标 → 相对字心 → 旋转 → 平移；直接烘焙进 path 数据，不留 transform / 文本
        const d = glyph.map(stroke => stroke.map(([nx, ny], k) => {
            const lx = (nx - 0.5) * gw, ly = (ny - 0.5) * gh;
            const rx = lx * cos - ly * sin + cx + jx, ry = lx * sin + ly * cos + cy + jy;
            return `${k ? 'L' : 'M'}${rx.toFixed(1)} ${ry.toFixed(1)}`;
        }).join('')).join('');
        p += `<path d="${d}" fill="none" stroke="${rc()}" stroke-width="${(2 + Math.random() * 1.2).toFixed(1)}" stroke-linejoin="round" stroke-linecap="round"/>`;
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${p}</svg>`;
}
app.get('/api/gate/captcha', (req, res) => {
    const text = randCaptchaText(4);
    const id = crypto.randomBytes(9).toString('hex');
    captchaStore.set(id, { text: text.toUpperCase(), expires: Date.now() + CAPTCHA_TTL });
    res.json({ ok: true, id, svg: generateCaptchaSvg(text) });
});
// 前端据此决定用 Turnstile 还是本地矢量验证码（只暴露公开的 site key）
app.get('/api/gate/config', (req, res) => res.json({ ok: true, turnstile: TURNSTILE_SITEKEY || null }));
// 向 Cloudflare 校验 Turnstile token；网络异常/超时一律判为失败（fail-closed），彻底不可用时用 GATE_DISABLE=1 急停
async function verifyTurnstile(token) {
    if (!token) return false;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 8000);
    try {
        const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ secret: TURNSTILE_SECRET, response: String(token) }),
            signal: ac.signal
        });
        const data = await r.json();
        return !!(data && data.success);
    } catch (e) {
        console.error('Turnstile verify failed:', e.message);
        return false;
    } finally { clearTimeout(timer); }
}
app.use((req, res, next) => {
    if (process.env.GATE_DISABLE === '1') return next();            // 急停开关（防锁死）
    if (GATE_SKIP.has(req.path)) return next();
    if (gateValid(parseCookies(req).gate_token)) return next();
    if ((req.headers.accept || '').includes('text/html')) return res.status(200).sendFile(path.join(__dirname, 'public', 'gate.html'));
    return res.status(401).json({ ok: false, gate: true, error: 'Gate authentication required' });
});
// 门禁登录：先校验图形验证码（一次性）→ 再校验密码 → 发 8h token（httpOnly cookie，同源请求自动携带）
app.post('/api/gate/login', async (req, res) => {
    const { password, captchaId, captcha, turnstileToken } = req.body || {};
    // 1) 人机校验：配置了 Turnstile 走 Cloudflare（海外无感），否则回退到本地矢量验证码
    if (TURNSTILE_SECRET) {
        if (!(await verifyTurnstile(turnstileToken))) return res.json({ ok: false, captcha: true, error: 'Human verification failed' });
    } else {
        const cap = captchaId && captchaStore.get(captchaId);
        const capOk = cap && cap.expires >= Date.now() && captcha && String(captcha).trim().toUpperCase() === cap.text;
        if (captchaId) captchaStore.delete(captchaId);              // 一次性，无论对错都作废
        if (!capOk) return res.json({ ok: false, captcha: true, error: 'Captcha incorrect or expired' });
    }
    // 2) 访问密码
    if (!password) return res.json({ ok: false, error: 'Password required' });
    if (crypto.createHash('sha256').update(String(password)).digest('hex') !== GATE_HASH) return res.json({ ok: false, error: 'Incorrect password' });
    const token = crypto.randomBytes(32).toString('hex');
    gateSessions[token] = Date.now() + GATE_DURATION;
    res.setHeader('Set-Cookie', `gate_token=${token}; Max-Age=${GATE_DURATION / 1000}; Path=/; HttpOnly; SameSite=Lax`);
    res.json({ ok: true });
});

// 政策文档已迁移到线上站点；旧的 /policy/* 本地副本已删除，这里兜底重定向，
// 避免浏览器缓存着旧版 JS 的用户点进去看到 404
app.get('/policy', (req, res) => res.redirect(302, POLICY_SITE_URL));
app.get('/policy/*', (req, res) => res.redirect(302, POLICY_SITE_URL));

app.use(express.static(path.join(__dirname, 'public')));

// 公海资源独立页面（已经过门禁中间件鉴权）
app.get('/public-pool', (req, res) => res.sendFile(path.join(__dirname, 'public', 'public-pool.html')));

const DB_PATH = path.join(__dirname, 'data', 'bd_registration.db');

// 按需连接：每次查询开关，避免锁库，DB Browser 可同时读写
function dbQuery(method, sql, params = []) {
    return new Promise((resolve, reject) => {
        const db = new sqlite3.Database(DB_PATH, sqlite3.OPEN_READWRITE | sqlite3.OPEN_CREATE, (err) => {
            if (err) { reject(err); return; }
            db.run('PRAGMA busy_timeout=5000', (err2) => {
                if (err2) { db.close(); reject(err2); return; }
                db[method](sql, params, function(err3, result) {
                    db.close();
                    if (err3) reject(err3);
                    else resolve(method === 'run' ? { id: this.lastID, changes: this.changes } : result);
                });
            });
        });
    });
}

function dbRun(sql, params) { return dbQuery('run', sql, params); }
function dbAll(sql, params) { return dbQuery('all', sql, params); }
function dbGet(sql, params) { return dbQuery('get', sql, params); }

// ---- Admin Auth System ----
const sessions = {};  // { token: { created: timestamp, expires: timestamp } }
const SESSION_DURATION = 8 * 60 * 60 * 1000;  // 8 hours

// Initialize admin_config table with default password on startup
async function initAdminConfig() {
    await dbRun(`CREATE TABLE IF NOT EXISTS admin_config (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
    )`);
    // 强制固定管理员密码（明文向负责人索取；此处仅存其 sha256）
    const fixedHash = process.env.SUPER_ADMIN_HASH || '9cb429afa5bef093cbd7a3755c5317a21506862a1487eb5f3de1e7eef9631e40';
    await dbRun('INSERT OR REPLACE INTO admin_config (key, value) VALUES (?, ?)', ['password_hash', fixedHash]);
    console.log('✅ Fixed admin password enforced');
}

function generateToken() {
    return crypto.randomBytes(32).toString('hex');
}

function hashPassword(pwd) {
    return crypto.createHash('sha256').update(pwd).digest('hex');
}

function cleanExpiredSessions() {
    const now = Date.now();
    Object.keys(sessions).forEach(token => {
        if (sessions[token].expires < now) delete sessions[token];
    });
}

function isValidSession(token) {
    cleanExpiredSessions();
    const s = sessions[token];
    if (!s) return false;
    if (s.expires < Date.now()) { delete sessions[token]; return false; }
    return true;
}
// 取会话角色（无效会话返回 ''）
function sessionRole(token) {
    if (!isValidSession(token)) return '';
    return (sessions[token] && sessions[token].role) || '';
}

// ==================== 多角色权限 ====================
// 角色 → 可编辑板块 / 可下载板块（super = 全部）
// 后端 ROLES 仅管"批量导入/下载"的二次校验（requireEdit=导入 / requireDownload=下载）。
// BD：下载+上传全部关闭→均为空。OPS：线索+入驻+Vendor 全开。（内联字段级编辑在前端控制，后端不涉及）
const ROLES = {
    bd:    { name: 'BD管理员',   allowedSections: [],                                     canDownload: [] },
    ops:   { name: '运营管理员', allowedSections: ['onboarding', 'vendor'],               canDownload: ['onboarding', 'vendor'] },
    super: { name: '超级管理员', allowedSections: ['leads', 'onboarding', 'vendor', 'analysis'], canDownload: ['all'] }
};
// 密码 hash（优先 env；super 未设则回退固定 hash，保证不需重设。明文向负责人索取）
const ADMIN_PASSWORDS = {
    bd:    process.env.BD_ADMIN_HASH || '',
    ops:   process.env.OPS_ADMIN_HASH || '',
    super: process.env.SUPER_ADMIN_HASH || '9cb429afa5bef093cbd7a3755c5317a21506862a1487eb5f3de1e7eef9631e40'
};
function roleCanEdit(role, section) {
    if (!role || !ROLES[role]) return false;
    if (role === 'super') return true;
    return ROLES[role].allowedSections.includes(section);
}
function roleCanDownload(role, section) {
    if (!role || !ROLES[role]) return false;
    if (role === 'super') return true;
    const d = ROLES[role].canDownload;
    return d.includes('all') || d.includes(section);
}
// 下载权限中间件工厂：校验 token 会话角色对该板块的下载权限（防绕过前端直连接口）
function requireDownload(section) {
    return function (req, res, next) {
        const token = req.headers['x-admin-token'] || req.query.token;
        if (!token || !isValidSession(token)) return res.status(401).json({ ok: false, error: 'Admin authentication required' });
        if (!roleCanDownload(sessionRole(token), section)) return res.status(403).json({ ok: false, error: '无下载权限 / No download permission for: ' + section });
        next();
    };
}
// 编辑权限中间件工厂（导入=编辑操作）
function requireEdit(section) {
    return function (req, res, next) {
        const token = req.headers['x-admin-token'] || req.query.token;
        if (!token || !isValidSession(token)) return res.status(401).json({ ok: false, error: 'Admin authentication required' });
        if (!roleCanEdit(sessionRole(token), section)) return res.status(403).json({ ok: false, error: '无编辑权限 / No edit permission for: ' + section });
        next();
    };
}

initAdminConfig().catch(err => console.error('Admin init error:', err));


// DChat 通知（支持按UID或姓名发送）
// DChat 发送重试策略：D-Chat 客户端偶发"暂时无法发送/发送过于频繁"，一次即弃会永久丢失提醒，
// 故对这类"瞬时失败"自动重试并退避；路径缺失等致命错误不重试（重试也没用）。
const DCHAT_MAX_ATTEMPTS = 3;
const DCHAT_BACKOFF_MS = [3000, 15000]; // 第1次失败等 3s、第2次失败等 15s 后再试（最多 3 次，最坏多耗 ~18s）
const dchatSleep = ms => new Promise(r => setTimeout(r, ms));
function isTransientDChatError(out) {
    return /客户端暂时无法发送|发送过于频繁|请稍后重试|timeout|ETIMEDOUT|ECONNRESET|EAGAIN/i.test(out || '');
}
async function sendDChatNotification(message, target = null) {
    const { exec } = require('child_process');
    const t = target || process.env.DCHAT_NOTIFY_USER || '663002';
    const escapedMsg = message.replace(/'/g, "'\\''");
    // If target is pure digits, use --by-target-uid; otherwise --by-target-user
    const arg = /^\d+$/.test(t)
        ? '--by-target-uid ' + t
        : '--by-target-user "' + t + '"';
    const cmd = `bash "${DWS_PATH}" message send-text ${arg} '${escapedMsg}'`;
    const runOnce = () => new Promise((resolve) => {
        exec(cmd, { maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
            const out = ((stdout || '') + (stderr || '')).trim();
            resolve({ ok: !error, out: out || (error && error.message) || 'unknown error' });
        });
    });
    for (let attempt = 1; attempt <= DCHAT_MAX_ATTEMPTS; attempt++) {
        let r;
        try { r = await runOnce(); }
        catch (e) { r = { ok: false, out: e.message }; }
        if (r.ok) {
            console.log(`✅ DChat通知发送成功${attempt > 1 ? `（第${attempt}次尝试）` : ''} ->`, t);
            return true;
        }
        const lastLine = String(r.out).split('\n').pop();
        const transient = isTransientDChatError(r.out);
        if (!transient || attempt === DCHAT_MAX_ATTEMPTS) {
            console.error(`❌ DChat通知失败（${transient ? '重试' + DCHAT_MAX_ATTEMPTS + '次仍失败' : '不可重试'}）-> ${t}:`, lastLine);
            return false;
        }
        const wait = DCHAT_BACKOFF_MS[attempt - 1] || 15000;
        console.warn(`⚠️ DChat瞬时失败，${wait / 1000}s 后重试（第${attempt + 1}次）-> ${t}:`, lastLine);
        await dchatSleep(wait);
    }
    return false;
}

// TEAM 常量已在文件顶部定义（来自 UID table.xlsx），此处直接复用。

// 归一化（小写、去重音、去标点、压空格），用于宽松姓名匹配（下拉框选定后多为精确匹配）
function normName(s) {
    return (s == null ? '' : String(s)).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
}
// 系统日志：写入 comments 表（author='系统'），供评论时间线展示进度/审核变更
function logSystemEvent(recordId, content) {
    if (!recordId || !content) return;
    dbRun('INSERT INTO comments (recordId, content, author, progressStatus, createdAt) VALUES (?,?,?,?,?)',
        [String(recordId), content, '系统', '', new Date().toISOString()]).catch(e => console.error('系统日志写入失败:', e.message));
}

// ==================== 财务/DDL 字段级审计 ====================
// 这些字段一旦被修改，写入历史记录（含操作角色），便于追溯"谁在什么时间从什么改成什么"
const AUDIT_FIELDS = {
    regFeeAmount: '注册费金额', regFeeStatus: '注册费状态', regFeeDdl: '注册费DDL', regFeeDeferAgreed: '注册费是否同意延期',
    depositAmount: '押金金额', depositStatus: '押金状态', depositDdl: '押金DDL', depositDeferAgreed: '押金是否同意延期',
    vendorCode: 'Vendor Code', vendorId: 'Vendor ID', bankAccount: '银行账号',
    procurementStatus: '采购注册', settlementRuleDate: '结算规则生效', period: 'Period'
};
const ROLE_LABEL = { bd: 'BD管理员', ops: '运营管理员', super: '超级管理员' };
const AUDIT_VAL_MAP = { paid: '已缴', unpaid: '未缴', yes: '是', no: '否' };
function fmtAuditVal(v) {
    if (v === undefined || v === null || String(v).trim() === '') return '空';
    return AUDIT_VAL_MAP[v] || String(v);
}
// 对比 prev 行与本次 fields，对发生变化的审计字段逐条写入历史记录（fire-and-forget）
function logFieldChanges(recordId, prevRow, fields, role) {
    if (!recordId) return;
    const roleText = ROLE_LABEL[role] || '未知角色';
    for (const k of Object.keys(AUDIT_FIELDS)) {
        if (fields[k] === undefined) continue;
        const before = prevRow ? prevRow[k] : undefined;
        const after = fields[k];
        if (String(before ?? '') === String(after ?? '')) continue;
        logSystemEvent(recordId, `${AUDIT_FIELDS[k]} 修改：${fmtAuditVal(before)} → ${fmtAuditVal(after)}（角色：${roleText}）`);
    }
}

// 在指定人员组里按姓名找 uid：name 的所有 token 都包含在某人全名 token 中即匹配
function findUidInGroup(name, group) {
    const toks = normName(name).split(' ').filter(Boolean);
    if (!toks.length) return null;
    for (const p of (group || [])) {
        const ptoks = normName(p.name).split(' ').filter(Boolean);
        if (toks.every(t => ptoks.includes(t))) return p.uid;
    }
    return null;
}
// 跨所有角色组按姓名找 uid（待办指派人可能是 VM / RM / ops / leader）
function findUidAnyGroup(name) {
    return findUidInGroup(name, TEAM.vm)
        || findUidInGroup(name, TEAM.rm)
        || findUidInGroup(name, TEAM.ops)
        || findUidInGroup(name, TEAM.leader)
        || null;
}
// 待办指派 → DChat 提醒被指派人（找不到 uid 则跳过，不打扰他人）
async function notifyTodoAssigned({ recordId, content, assignee, dueDate, createdBy }) {
    try {
        const uid = findUidAnyGroup(assignee);
        if (!uid) { console.warn('⚠️ 待办指派提醒：未找到 assignee 对应 UID，跳过 ->', assignee); return; }
        const lead = await dbGet('SELECT companyName, vmName FROM leads WHERE id=?', [String(recordId)]).catch(() => null);
        const msg = `📋 新待办提醒 / New Todo Assigned\n` +
            `任务 / Task: ${content}\n` +
            `公司 / Company: ${lead?.companyName || '-'}\n` +
            (dueDate ? `截止日期 / Due: ${dueDate}\n` : '') +
            `指派人 / Assigned by: ${createdBy || '-'}\n` +
            `请及时跟进处理。 / Please follow up.`;
        sendDChatNotification(msg, uid);
    } catch (e) { console.error('❌ 待办指派提醒失败:', e.message); }
}

// ==================== DChat 通知规则表 ====================
const NOTIFY_RULES = [
    {
        node: 'Contract Requested',     // 触发节点（谈判进度更新进入）
        field: 'vmName',                // 取线索字段姓名做匹配
        role: 'ops',                    // 在 ops 组内查（vmName 不会命中）→ 故走 fallback
        fallback: 'ops',                // 无匹配 → 通知 ops 组（Andrea，本就是审核人）
        template: (record) =>
            `📃 合同需求提醒 / Contract Request Reminder\n` +
            `VM: ${record.vmName || '-'}\n` +
            `公司 / Company: ${record.companyName || '-'}\n` +
            `入驻文件链接 / Entry file: ${record.entryFileLink || '未提交 / Not submitted'}\n` +
            `请及时审核入驻文件并尽快反馈审核完毕的合同以便签署\n` +
            `Please review the entry file and send back the verified contract for signing ASAP.`
    },
    {
        node: 'Contract Signed',
        field: 'handoverRM',            // 通知交接RM
        role: 'rm',
        fallback: 'leader',             // 无匹配（未指定交接RM）→ 只发 leader
        template: (record) =>
            `✅ 合同已签署 / Contract Signed\n` +
            `VM: ${record.vmName || '-'}\n` +
            `公司 / Company: ${record.companyName || '-'}\n` +
            `合同链接 / Contract: ${record.contractLink || '无 / N/A'}\n` +
            `请尽快启动28天交接流程\n` +
            `Please start the 28-day handover process ASAP.`
    }
];

// 谈判进度变更 → 命中规则发通知：先按 record[field] 在 TEAM[role] 找 uid，找不到则 fallback 整个角色组
async function runNotifyRules(id, newProgress, prevProgress) {
    try {
        if (!newProgress || newProgress === prevProgress) return;   // 仅在「成功更新进入该节点」时触发一次
        const rules = NOTIFY_RULES.filter(r => r.node === newProgress);
        if (!rules.length) return;
        if (!canNotify(id, newProgress)) return;                    // 5 分钟内同记录同节点不重复
        const record = await dbGet('SELECT * FROM leads WHERE id=?', [id]).catch(() => null);
        if (!record) return;
        for (const rule of rules) {
            const msg = rule.template(record);
            const uid = findUidInGroup(record[rule.field], TEAM[rule.role] || []);
            if (uid) { sendDChatNotification(msg, uid); continue; }
            // 无匹配 → 按规则 fallback（默认只发 leader；可指定其他角色组）
            const fbGroup = TEAM[rule.fallback] || TEAM.leader || [];
            fbGroup.forEach(p => sendDChatNotification(msg, p.uid));
        }
    } catch (e) { console.error('❌ 通知规则执行失败:', e.message); }
}

// 线索登记成功 → 通知所属 VM（按 vmName 匹配）+ leader
function notifyLeadRegistered(vmName, companyName) {
    try {
        const msg = `🆕 新线索登记成功 / New Lead Registered\n` +
            `VM: ${vmName || '-'}\n` +
            `公司 / Company: ${companyName || '-'}\n` +
            `该线索已成功登记。 / The lead has been registered successfully.`;
        const targets = new Set(TEAM.leader.map(p => p.uid));
        const vmUid = findUidInGroup(vmName, TEAM.vm);
        if (vmUid) targets.add(vmUid);
        targets.forEach(uid => sendDChatNotification(msg, uid));
    } catch (e) { console.error('❌ 登记提醒发送失败:', e.message); }
}

// 交接RM 分配成功 → 通知被分配的 RM（按 handoverRM 匹配）+ leader
async function notifyHandoverAssigned(id) {
    try {
        const r = await dbGet('SELECT * FROM leads WHERE id=?', [id]).catch(() => null);
        if (!r) return;
        const msg = `🤝 交接RM 分配成功 / Handover RM Assigned\n` +
            `VM: ${r.vmName || '-'}\n` +
            `公司 / Company: ${r.companyName || '-'}\n` +
            `Vendor Code: ${r.vendorCode || '-'}\n` +
            `交接RM / Handover RM: ${r.handoverRM || '-'}`;
        const targets = new Set(TEAM.leader.map(p => p.uid));
        const rmUid = findUidInGroup(r.handoverRM, TEAM.rm);
        if (rmUid) targets.add(rmUid);
        targets.forEach(uid => sendDChatNotification(msg, uid));
    } catch (e) { console.error('❌ 交接提醒发送失败:', e.message); }
}

// 初始化表结构（启动时一次）
async function initDatabase() {
    try {
        await dbRun(`CREATE TABLE IF NOT EXISTS leads (
            id INTEGER PRIMARY KEY AUTOINCREMENT, vmName TEXT NOT NULL, supplierType TEXT,
            companyName TEXT NOT NULL, contactName TEXT, contactPhone TEXT, whatsapp TEXT,
            contactEmail TEXT, city TEXT, zone TEXT, entryFileLink TEXT, contractLink TEXT,
            negotiationProgress TEXT DEFAULT '', settlementProgress TEXT DEFAULT '',
            progressTimestamp TEXT, comment TEXT DEFAULT '', plannedOperationDate TEXT,
            handoverRM TEXT, handoverNotified INTEGER DEFAULT 0, edited INTEGER DEFAULT 0,
            timestamp TEXT NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
        console.log('✅ 数据库初始化成功');
        // 迁移：添加入驻跟进新字段
        const newCols = [
            'period TEXT DEFAULT ""',
            'mark TEXT DEFAULT ""',
            'fileAudit TEXT DEFAULT "pending"',
            'vendorCode TEXT DEFAULT ""',
            'vendorId TEXT DEFAULT ""',
            'bankAccount TEXT DEFAULT ""',
            'regFeeStatus TEXT DEFAULT "unpaid"',
            'regFeeDate TEXT DEFAULT ""',
            'depositStatus TEXT DEFAULT "unpaid"',
            'depositDate TEXT DEFAULT ""',
            'regFeeAmount TEXT DEFAULT ""',
            'regFeeDdl TEXT DEFAULT ""',
            'depositAmount TEXT DEFAULT ""',
            'depositDdl TEXT DEFAULT ""',
            'regFeeDeferAgreed TEXT DEFAULT ""',
            'depositDeferAgreed TEXT DEFAULT ""',
            'procurementStatus TEXT DEFAULT "pending"',
            'settlementRuleDate TEXT DEFAULT ""'
         , 'casNumber TEXT DEFAULT ""'
         // SLA 填写时间戳（监控字段从空变为有值的时刻）
         , 'vendorCodeFilledAt TEXT DEFAULT ""'
         , 'vendorIdFilledAt TEXT DEFAULT ""'
         , 'bankAccountFilledAt TEXT DEFAULT ""'
         , 'procurementFilledAt TEXT DEFAULT ""'
         // 流失唤醒标记（重新谈判）
         , 'reactivatedAt TEXT DEFAULT ""'
         , 'reactivateCount INTEGER DEFAULT 0'
         // Vendor 清单：是否活跃（手动维护，active/inactive，空=按签约状态推断）
         , 'vendorActive TEXT DEFAULT ""'
         // 记录来源：'' 普通线索 / 'vendor_import' 历史 Vendor 导入（仅在 Vendor 清单展示）
         , 'source TEXT DEFAULT ""'
         // 节点时间监控：CR→CS 耗时、文件审核耗时
         , 'contractRequestedAt TEXT DEFAULT ""'
         , 'contractSentAt TEXT DEFAULT ""'
         , 'fileAuditRequestedAt TEXT DEFAULT ""'
         , 'fileAuditDoneAt TEXT DEFAULT ""'
         // 谈判进度 SLA 暂停：文件审核驳回期间累计暂停毫秒 + 当前驳回开始时刻
         , 'slaPausedMs INTEGER DEFAULT 0'
         , 'fileAuditRejectedAt TEXT DEFAULT ""'
         // Vendor 背景信息（抽屉里维护，自由文本，1 条线索 1 份）
         , 'vendorBackground TEXT DEFAULT ""'
         // 首次激活时间：首次到达 Contract Signed 的时刻，永不清除（签约后流失仍保留→留在入驻/Vendor 管线）
         , 'activatedAt TEXT DEFAULT ""'
         // 线索背景问卷（登记时填写，1 条线索 1 份，替代原自由文本 vendorBackground 展示）
         , 'surveyActivities TEXT DEFAULT ""'
         , 'surveyCities TEXT DEFAULT ""'
         , 'surveyMerchants TEXT DEFAULT ""'
         , 'surveyCollabPeriod TEXT DEFAULT ""'
         , 'surveyYearsIncorp TEXT DEFAULT ""'
         , 'surveyYearsIndividual TEXT DEFAULT ""'
         , 'surveyFleetSize TEXT DEFAULT ""'
         , 'surveyHowFound TEXT DEFAULT ""'
         , 'newZoneWaiver INTEGER DEFAULT 0'  // 开新区免注册费额度（活动达标发放，消耗型）
         // 结算台账（vendor_settlement_*.html 导入，按 vendorCode 覆盖更新；与注册费/押金费项相互独立）
         , 'settlement_debt REAL DEFAULT NULL'         // 欠款余额：负值 = Vendor 欠滴滴
         , 'settlement_mx_out REAL DEFAULT NULL'       // 未结清总额
         , 'settlement_mx_ovd7 REAL DEFAULT NULL'      // 7 天逾期金额
         , 'settlement_mx_ovd30 REAL DEFAULT NULL'     // 30 天逾期金额
         , 'settlement_ovd7_rate REAL DEFAULT NULL'    // 7 天逾期率（小数，如 0.5934）
         , 'settlement_ovd30_rate REAL DEFAULT NULL'   // 30 天逾期率（小数）
         , 'settlement_set_wk TEXT DEFAULT NULL'       // 近 8 周结算：JSON [{week,amount}]
         , 'settlement_updated_at TEXT DEFAULT NULL'   // 本条结算数据导入时间
         // Vendor 月度分级结果（来源：月度 RESULTS 台账，如 JUNE RESULTS.xlsx；按月覆盖）
         , 'vendorLevel TEXT DEFAULT NULL'            // S / A / B
         , 'vendorLevelPoints REAL DEFAULT NULL'      // Total Points
         , 'vendorLevelMonth TEXT DEFAULT NULL'       // 分级所属月份，如 2026-06
         , 'vendorLevelUpdatedAt TEXT DEFAULT NULL'   // 写入时间
         // 运营周期（来源：Vendor shift tracker 的 Vendor Status 表；ISO 日期字符串 YYYY-MM-DD）
         , 'firstOnline TEXT DEFAULT NULL'            // First online 首次上线日期
         , 'endOf TEXT DEFAULT NULL'                  // End of protection 保护期结束日期
         // 排班 & 运营区域（来源 Vendor shift tracker 的 MUST_CHECKVendor schedule；覆盖式，只留最新一周）
         // JSON 数组，一个 Vendor 可多区域：[{z:"7",p:"P0",s:"Y"}, ...]  z=OP zone / p=Zone priority / s=Shift schedule?
         , 'shiftZones TEXT DEFAULT NULL'
         // 每日运营数据（来源 Target_daily_tracker 的 Vendor Achievement；覆盖式）
         // JSON 数组按日期升序：[{d:"2026-07-15", online:82, ach:0.48}, ...]  online=上线骑手数 / ach=slot 达成率
         , 'dailyOps TEXT DEFAULT NULL'
             ];
        for (const col of newCols) {
            try { await dbRun('ALTER TABLE leads ADD COLUMN ' + col); } catch(e) { /* col exists */ }
        }
        // 跟进功能：评论 / 待办两张表
        await dbRun(`CREATE TABLE IF NOT EXISTS comments (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            recordId TEXT NOT NULL,
            content TEXT NOT NULL,
            author TEXT NOT NULL,
            progressStatus TEXT,
            createdAt TEXT NOT NULL
        )`);
        await dbRun(`CREATE TABLE IF NOT EXISTS todos (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            recordId TEXT NOT NULL,
            content TEXT NOT NULL,
            assignee TEXT NOT NULL,
            dueDate TEXT,
            done INTEGER DEFAULT 0,
            createdBy TEXT NOT NULL,
            createdAt TEXT NOT NULL,
            doneAt TEXT
        )`);
        // 公海资源池：字段对齐 leads，额外加来源标记 lead_source（Manual 手工 / GoogleSheet 同步）
        await dbRun(`CREATE TABLE IF NOT EXISTS public_leads (
            id INTEGER PRIMARY KEY AUTOINCREMENT, vmName TEXT DEFAULT '', supplierType TEXT,
            companyName TEXT NOT NULL, contactName TEXT, contactPhone TEXT, whatsapp TEXT,
            contactEmail TEXT, city TEXT, zone TEXT, entryFileLink TEXT, contractLink TEXT,
            lead_source TEXT DEFAULT 'Manual',
            timestamp TEXT NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
        // 开新区申请：每个 Vendor(lead) 仅一条（leadId 主键 → 再次提交覆盖）
        await dbRun(`CREATE TABLE IF NOT EXISTS zone_applications (
            leadId INTEGER PRIMARY KEY, city TEXT, zone TEXT, applicant TEXT,
            feeWaived INTEGER DEFAULT 0, createdAt TEXT DEFAULT CURRENT_TIMESTAMP)`);
        try { await dbRun('ALTER TABLE zone_applications ADD COLUMN feeWaived INTEGER DEFAULT 0'); } catch (e) { /* 已存在 */ }
        // 开新区申请审批：code 编号 + 状态 pending/approved/rejected + 发送时间戳（Fernando DChat 回复审批）
        for (const col of ['code TEXT', "status TEXT DEFAULT 'approved'", 'sentTs INTEGER', 'resolvedAt TEXT']) {
            try { await dbRun('ALTER TABLE zone_applications ADD COLUMN ' + col); } catch (e) { /* 已存在 */ }
        }
        // 换区申请：多条历史，状态 pending/approved/rejected；code 为审批编号
        await dbRun(`CREATE TABLE IF NOT EXISTS zone_change_requests (
            id INTEGER PRIMARY KEY AUTOINCREMENT, leadId INTEGER, code TEXT,
            fromCity TEXT, fromZone TEXT, toCity TEXT, toZone TEXT,
            applicant TEXT, status TEXT DEFAULT 'pending',
            sentTs INTEGER, resolvedAt TEXT, createdAt TEXT DEFAULT CURRENT_TIMESTAMP)`);
        // 押金延期缴纳申请：同样走 Fernando DChat 回复审批；同意后写回 depositDdl
        await dbRun(`CREATE TABLE IF NOT EXISTS deposit_defer_requests (
            id INTEGER PRIMARY KEY AUTOINCREMENT, leadId INTEGER, code TEXT,
            oldDdl TEXT, newDdl TEXT, reason TEXT,
            applicant TEXT, status TEXT DEFAULT 'pending',
            sentTs INTEGER, resolvedAt TEXT, createdAt TEXT DEFAULT CURRENT_TIMESTAMP)`);
        // 中文表头视图 leads_cn：同一份数据、表头全中文，供 DB Browser 对照查看。
        // App 全程只读写 leads，从不碰 leads_cn；视图只读、每次启动按实际列重建，出错只跳过、不影响启动。
        try {
            const cnMap = {
                id:'序号', vmName:'VM姓名', supplierType:'供应商类型', companyName:'公司名称',
                contactName:'联系人姓名', contactPhone:'联系人电话', whatsapp:'WhatsApp', contactEmail:'联系人邮箱',
                city:'计划运营城市', zone:'计划运营区域', entryFileLink:'入驻文件链接', contractLink:'合同链接',
                negotiationProgress:'谈判进度', settlementProgress:'结算进度(旧)', progressTimestamp:'进度更新时间(SLA起点)',
                plannedOperationDate:'计划运营日期', handoverRM:'交接RM', handoverNotified:'是否已通知交接',
                edited:'是否已修改', timestamp:'登记时间', created_at:'创建时间', updated_at:'更新时间',
                sync_status:'同步状态', last_sync_time:'最后同步时间', comment:'评论(流失原因)', mark:'备注标记',
                fileAudit:'文件审核状态', vendorCode:'VendorCode', vendorId:'VendorID', bankAccount:'银行账号',
                regFeeStatus:'注册费状态', regFeeDate:'注册费缴纳日期', depositStatus:'押金状态', depositDate:'押金缴纳日期',
                procurementStatus:'采购注册状态', settlementRuleDate:'结算规则生效日期', period:'周期Period',
                regFeeAmount:'注册费金额', regFeeDdl:'注册费DDL', depositAmount:'押金金额', depositDdl:'押金DDL',
                regFeeDeferAgreed:'注册费是否同意延期', depositDeferAgreed:'押金是否同意延期', casNumber:'合同流程号CAS',
                vendorCodeFilledAt:'VendorCode填写时间', vendorIdFilledAt:'VendorID填写时间', bankAccountFilledAt:'银行账号填写时间',
                procurementFilledAt:'采购完成时间', settlementRuleFilledAt:'结算规则填写时间', reactivatedAt:'流失唤醒时间',
                reactivateCount:'唤醒次数', vendorActive:'是否活跃', source:'记录来源', contractRequestedAt:'合同请求时间',
                contractSentAt:'合同发送时间', fileAuditRequestedAt:'文件审核请求时间', fileAuditDoneAt:'文件审核完成时间'
            };
            const existing = await dbAll('PRAGMA table_info(leads)');
            const selectCols = existing
                .filter(c => cnMap[c.name])
                .map(c => `"${c.name}" AS "${cnMap[c.name]}"`)
                .join(', ');
            if (selectCols) {
                await dbRun('DROP VIEW IF EXISTS leads_cn');
                await dbRun('CREATE VIEW leads_cn AS SELECT ' + selectCols + ' FROM leads');
                console.log('✅ 中文表头视图 leads_cn 就绪');
            }
        } catch (e) {
            console.log('⚠️ 中文视图创建跳过（不影响系统）:', e.message);
        }
    } catch (e) {
        // DB Browser 可能在占用数据库，表已存在则跳过
        if (e.code === 'SQLITE_BUSY') {
            console.log('⚠️ 数据库被DB Browser占用，跳过初始化（表已存在则无影响）');
        } else {
            console.error('❌ 数据库初始化失败:', e.message);
        }
    }
}

// ==================== 自动备份（防数据丢失） ====================
const BACKUP_DIR = path.join(__dirname, 'data', 'backups');
const { exec } = require('child_process');
// ==================== Cooper CLI Helper ====================
function execDws(args) {
    return new Promise((resolve, reject) => {
        const cmd = `bash "${DWS_PATH}" ${args}`;
        console.log('执行 dws 命令:', cmd.substring(0, 200));
        exec(cmd, { maxBuffer: 1024 * 1024 * 10, timeout: 60000 }, (error, stdout, stderr) => {
            if (error) {
                console.error('dws 命令错误:', stderr);
                reject(new Error(stderr || error.message));
                return;
            }
            try {
                const result = JSON.parse(stdout);
                if (result.ok) resolve(result.data);
                else reject(new Error(result.error?.message || 'dws 返回异常'));
            } catch (e) {
                // 非 JSON 输出，直接返回文本
                resolve(stdout.trim());
            }
        });
    });
}

async function backupDatabase(pushToCloud = false) {
    try {
        if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
        const now = new Date();
        const dateStr = now.toISOString().split('T')[0];
        const timeStr = now.toISOString().replace(/[:.]/g, '-').split('T')[1];
        const backupFile = path.join(BACKUP_DIR, `bd_registration_${dateStr}_${timeStr}.db`);
        fs.copyFileSync(DB_PATH, backupFile);
        // 只保留最近7天本地备份
        const files = fs.readdirSync(BACKUP_DIR).filter(f => f.endsWith('.db')).sort();
        while (files.length > 7) {
            fs.unlinkSync(path.join(BACKUP_DIR, files.shift()));
        }
        console.log(`💾 本地备份完成: ${backupFile}`);
        // 推送到Cooper个人空间（只推送不回读，纯归档）
        if (pushToCloud) await pushBackupToCloud(backupFile);
    } catch (e) { console.error('⚠️ 备份失败:', e.message); }
}

async function pushBackupToCloud(backupFile) {
    try {
        const cmd = `bash "${DWS_PATH}" space upload "${backupFile}" --space-id 0 --output json`;
        await new Promise((resolve, reject) => {
            exec(cmd, { maxBuffer: 1024*1024, timeout: 60000 }, (error, stdout) => {
                if (error) { reject(error); return; }
                try {
                    const result = JSON.parse(stdout);
                    if (result.ok) {
                        console.log(`☁️ 云端归档完成: ${path.basename(backupFile)}`);
                        resolve(result);
                    } else { reject(new Error(result.error?.message || 'upload failed')); }
                } catch (e) { resolve(stdout); }
            });
        });
    } catch (e) { console.error('⚠️ 云端归档失败:', e.message); }
}

function calculateHandoverCountdown(plannedDate) {
    if (!plannedDate) return null;
    const planned = new Date(plannedDate);
    if (isNaN(planned.getTime())) return null;
    const deadline = new Date(planned);
    deadline.setDate(deadline.getDate() + 28);
    const today = new Date(); today.setHours(0,0,0,0); deadline.setHours(0,0,0,0);
    return Math.ceil((deadline - today) / 86400000);
}

async function checkHandoverDeadlines() {
    try {
        const records = await dbAll("SELECT * FROM leads WHERE handoverNotified = 0 AND plannedOperationDate IS NOT NULL AND plannedOperationDate != '' AND negotiationProgress = 'Contract Signed'");
        let count = 0;
        for (const r of records) {
            const cd = calculateHandoverCountdown(r.plannedOperationDate);
            if (cd !== null && cd <= 0) {
                const rmInfo = r.handoverRM ? `\n交接RM / Handover RM: ${r.handoverRM}` : '\n⚠️ 尚未指定交接RM，请尽快选择！ / Handover RM not assigned yet, please assign ASAP!';
                const msg = `🔔 运营交接提醒（4周倒计时已到期） / Handover Reminder (4-week countdown expired)

供应商 / Supplier: ${r.companyName}
VM: ${r.vmName}
计划运营日期 / Planned Operation Date: ${r.plannedOperationDate}${rmInfo}

该资源的28天交接倒计时已结束，请及时跟进处理。
The 28-day handover countdown has ended. Please follow up promptly.`;
                const sent = await sendDChatNotification(msg);
                if (sent) {
                    await dbRun("UPDATE leads SET handoverNotified = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?", [r.id]);
                    count++;
                }
            }
        }
        console.log(`✅ 交接倒计时: ${count} 条已发送DChat通知`);
    } catch (e) { console.error('❌ 交接检查失败:', e.message); }
}

// ==================== API ====================

app.get('/api/records', async (req, res) => {
    try { res.json({ ok: true, data: await dbAll('SELECT * FROM leads ORDER BY created_at DESC') }); }
    catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// 团队人员映射表（前端下拉框数据源）
app.get('/api/team', (req, res) => {
    res.json({ ok: true, data: TEAM });
});

// ==================== 开新区申请（每个 Vendor 仅一条，覆盖） ====================
app.get('/api/zone-applications', async (req, res) => {
    try { res.json({ ok: true, data: await dbAll('SELECT * FROM zone_applications') }); }
    catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
app.post('/api/zone-application', async (req, res) => {
    try {
        const { leadId, city, zone } = req.body;
        if (!leadId || !city || !zone) return res.status(400).json({ ok: false, error: '缺少 leadId / city / zone' });
        const lead = await dbGet('SELECT id, companyName, vendorCode, newZoneWaiver, handoverRM, vmName FROM leads WHERE id=?', [leadId]).catch(() => null);
        if (!lead) return res.status(404).json({ ok: false, error: '记录不存在' });
        const ap = applicantLabel(lead);
        const applicant = ap.text;
        const createdAt = new Date().toISOString();
        // 免注册费额度（消耗型）：本次申请若有额度则免费并扣减 1
        const waiverBefore = parseInt(lead.newZoneWaiver, 10) || 0;
        const feeWaived = waiverBefore > 0 ? 1 : 0;
        const code = crypto.randomBytes(2).toString('hex').toUpperCase();   // 4 位审批编号
        const sentTs = Date.now();
        // leadId 为主键 → INSERT OR REPLACE 实现「单条覆盖」；status=pending 待 Fernando 审批
        await dbRun('INSERT OR REPLACE INTO zone_applications (leadId, city, zone, applicant, feeWaived, createdAt, code, status, sentTs) VALUES (?,?,?,?,?,?,?,?,?)',
            [leadId, city, zone, applicant, feeWaived, createdAt, code, 'pending', sentTs]);
        if (feeWaived) await dbRun('UPDATE leads SET newZoneWaiver=? WHERE id=?', [waiverBefore - 1, leadId]);
        const vname = lead.vendorCode || lead.companyName || ('#' + leadId);
        const feeLine = feeWaived ? `注册费 / Fee: 免注册费（活动达标）/ Waived\n` : '';
        // ① 发 Fernando：带审批编号 + 回复 Approve/Reject
        const fernMsg = `🆕 开新区申请审批 / New Zone Application [编号 ${code}]\n`
            + `Vendor: ${vname}${(lead.companyName && lead.vendorCode) ? ' · ' + lead.companyName : ''}\n`
            + `目标 / To: ${city} / ${zone}\n` + feeLine
            + `申请人 / By: ${applicant}\n` + ap.warn
            + `请直接回复本对话：Approve ${code}  或  Reject ${code}`;
        // ② 发提交人（RM，无则 VM）：告知已提交、等待 Fernando 审批
        const submitMsg = `🆕 开新区申请已提交 / New Zone Application Submitted [编号 ${code}]\n`
            + `Vendor: ${vname}${(lead.companyName && lead.vendorCode) ? ' · ' + lead.companyName : ''}\n`
            + `目标 / To: ${city} / ${zone}\n` + feeLine
            + `该申请等待 Fernando 审批 / Awaiting ${ZONE_APPROVER.name}'s approval.`;
        if (ZONE_TEST_REDIRECT) {
            sendDChatNotification(fernMsg, ZONE_TEST_REDIRECT);
            sendDChatNotification(submitMsg, ZONE_TEST_REDIRECT);
        } else {
            sendDChatNotification(fernMsg, ZONE_APPROVER.uid);   // Fernando 审批
            const rmUid = findUidInGroup(lead.handoverRM, TEAM.rm) || findUidAnyGroup(lead.handoverRM);
            const vmUid = findUidInGroup(lead.vmName, TEAM.vm) || findUidAnyGroup(lead.vmName);
            const submitterUid = rmUid || vmUid;
            if (submitterUid) sendDChatNotification(submitMsg, submitterUid);   // 提交人：等待审批
        }
        logSystemEvent(leadId, `开新区申请：${city} / ${zone}` + (feeWaived ? '（活动达标·免注册费，额度-1）' : '') + `（编号 ${code}，已发 Fernando 审批 + ${lead.handoverRM ? 'RM ' + lead.handoverRM : (lead.vmName ? 'VM ' + lead.vmName : '(无RM/VM)')} 等待通知）`);
        res.json({ ok: true, code, data: { leadId, city, zone, applicant, feeWaived, createdAt, code, status: 'pending', waiverRemaining: Math.max(0, waiverBefore - feeWaived) } });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// 申请人显示口径：已分配交接 RM → 显示 RM；未分配 → 显示初登记 VM 并提示该 Vendor 尚未分配 RM
// （登录态只有角色没有具体人，直接显示 role 无法定位到人，故一律回落到 RM/VM）
function applicantLabel(lead) {
    const rm = String((lead && lead.handoverRM) || '').trim();
    if (rm) return { text: 'RM ' + rm, warn: '' };
    const vm = String((lead && lead.vmName) || '').trim();
    if (vm) return { text: 'VM ' + vm, warn: '⚠️ 该 Vendor 尚未分配 RM / No RM assigned yet\n' };
    return { text: 'anonymous', warn: '⚠️ 该 Vendor 尚未分配 RM / VM / No RM or VM on record\n' };
}

// ==================== 换区申请（Fernando DChat 回复审批） ====================
app.get('/api/zone-change-requests', async (req, res) => {
    try { res.json({ ok: true, data: await dbAll('SELECT * FROM zone_change_requests ORDER BY id DESC') }); }
    catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
app.post('/api/zone-change-request', async (req, res) => {
    try {
        const { leadId, toCity, toZone } = req.body;
        if (!leadId || !toCity || !toZone) return res.status(400).json({ ok: false, error: '缺少 leadId / toCity / toZone' });
        const lead = await dbGet('SELECT id, companyName, vendorCode, city, zone, handoverRM, vmName FROM leads WHERE id=?', [leadId]).catch(() => null);
        if (!lead) return res.status(404).json({ ok: false, error: '记录不存在' });
        const ap = applicantLabel(lead);
        const applicant = ap.text;
        const code = crypto.randomBytes(2).toString('hex').toUpperCase();  // 4 位审批编号
        const sentTs = Date.now();
        const createdAt = new Date().toISOString();
        await dbRun(`INSERT INTO zone_change_requests (leadId, code, fromCity, fromZone, toCity, toZone, applicant, status, sentTs, createdAt)
                     VALUES (?,?,?,?,?,?,?, 'pending', ?, ?)`,
            [leadId, code, lead.city || '', lead.zone || '', toCity, toZone, applicant, sentTs, createdAt]);
        const vname = lead.vendorCode || lead.companyName || ('#' + leadId);
        const msg = `🔄 换区申请审批 / Zone Change [编号 ${code}]\n`
            + `Vendor: ${vname}${(lead.companyName && lead.vendorCode) ? ' · ' + lead.companyName : ''}\n`
            + `原区 / From: ${lead.city || '-'} / ${lead.zone || '-'}\n`
            + `目标 / To: ${toCity} / ${toZone}\n`
            + `申请人 / By: ${applicant}\n`
            + ap.warn
            + `请直接回复本对话：Approve ${code}  或  Reject ${code}`;
        sendDChatNotification(msg, ZONE_APPROVER.uid);  // 异步，不阻塞
        logSystemEvent(leadId, `换区申请：${lead.city || '-'}/${lead.zone || '-'} → ${toCity}/${toZone}（编号 ${code}，已发 Fernando 审批）`);
        res.json({ ok: true, code });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ==================== 押金延期缴纳申请（Fernando DChat 回复审批） ====================
app.get('/api/deposit-defer-requests', async (req, res) => {
    try { res.json({ ok: true, data: await dbAll('SELECT * FROM deposit_defer_requests ORDER BY id DESC') }); }
    catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
app.post('/api/deposit-defer-request', async (req, res) => {
    try {
        const { leadId, newDdl, reason } = req.body;
        if (!leadId || !newDdl) return res.status(400).json({ ok: false, error: '缺少 leadId / newDdl' });
        const lead = await dbGet('SELECT id, companyName, vendorCode, depositDdl, depositAmount, handoverRM, vmName FROM leads WHERE id=?', [leadId]).catch(() => null);
        if (!lead) return res.status(404).json({ ok: false, error: '记录不存在' });
        const dup = await dbGet("SELECT id FROM deposit_defer_requests WHERE leadId=? AND status='pending'", [leadId]).catch(() => null);
        if (dup) return res.json({ ok: false, error: '该 Vendor 已有待审批的押金延期申请' });
        const ap = applicantLabel(lead);
        const applicant = ap.text;
        const code = crypto.randomBytes(2).toString('hex').toUpperCase();
        const sentTs = Date.now();
        const createdAt = new Date().toISOString();
        await dbRun(`INSERT INTO deposit_defer_requests (leadId, code, oldDdl, newDdl, reason, applicant, status, sentTs, createdAt)
                     VALUES (?,?,?,?,?,?, 'pending', ?, ?)`,
            [leadId, code, lead.depositDdl || '', newDdl, reason || '', applicant, sentTs, createdAt]);
        const vname = lead.vendorCode || lead.companyName || ('#' + leadId);
        const msg = `💰 押金延期申请审批 / Deposit Deferral [编号 ${code}]\n`
            + `Vendor: ${vname}${(lead.companyName && lead.vendorCode) ? ' · ' + lead.companyName : ''}\n`
            + `押金 / Amount: ${lead.depositAmount || '-'}\n`
            + `原 DDL / Current: ${lead.depositDdl || '-'}\n`
            + `申请延期至 / Requested: ${newDdl}\n`
            + (reason ? `原因 / Reason: ${reason}\n` : '')
            + `申请人 / By: ${applicant}\n`
            + ap.warn
            + `请直接回复本对话：Approve ${code}  或  Reject ${code}`;
        sendDChatNotification(msg, ZONE_APPROVER.uid);
        logSystemEvent(leadId, `押金延期申请：${lead.depositDdl || '-'} → ${newDdl}（编号 ${code}，已发 Fernando 审批）`);
        res.json({ ok: true, code });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// 一次性回填：历史「文件审核=驳回」记录缺 fileAuditRejectedAt（SLA 暂停起点）→ 从驳回评论时间恢复，
// 取不到则用当前时间兜底。缺这个时间戳会导致 SLA 显示「暂停」却仍在继续计时。幂等：只补空值。
async function backfillFileAuditRejectedAt() {
    try {
        const rows = await dbAll("SELECT id FROM leads WHERE fileAudit='rejected' AND (fileAuditRejectedAt IS NULL OR fileAuditRejectedAt='')");
        if (!rows || !rows.length) return;
        let filled = 0;
        for (const r of rows) {
            const c = await dbGet(
                `SELECT createdAt FROM comments WHERE recordId=?
                   AND (content LIKE '%文件审核驳回%' OR content LIKE '%File audit rejected%' OR content LIKE '%Auditoría rechazada%')
                 ORDER BY createdAt DESC LIMIT 1`, [String(r.id)]).catch(() => null);
            const ts = (c && c.createdAt) ? c.createdAt : new Date().toISOString();
            await dbRun('UPDATE leads SET fileAuditRejectedAt=? WHERE id=?', [ts, r.id]);
            filled++;
        }
        console.log(`✅ 回填 SLA 暂停起点 fileAuditRejectedAt：${filled} 条驳回记录`);
    } catch (e) { console.warn('⚠️ 回填 fileAuditRejectedAt 失败:', e.message); }
}

// 识别 Fernando 回复的决定：同意 / 拒绝 / null（无法判定）
function parseZoneDecision(text) {
    const t = String(text || '').toLowerCase();
    if (/拒绝|驳回|不同意|reject|deny|decline|❌/.test(t)) return 'rejected';   // 「不同意」优先于「同意」
    if (/同意|通过|approve|agree|accept|✅/.test(t)) return 'approved';
    return null;
}
// 机器人自身模板 → 不当作回复（自测/回显防误判）
const APPROVAL_OWN_MARKERS = ['换区申请审批', '押金延期申请审批', '开新区申请审批', '开新区申请已提交', '请直接回复本对话',
    '换区申请已同意', '换区申请被拒', '押金延期已同意', '押金延期申请被拒', '开新区申请已通过', '开新区申请被拒'];
// 在 Fernando 的回复里匹配某条待审申请的决定
function matchApprovalDecision(req, fromFernando, singlePending) {
    for (const m of fromFernando) {
        if ((m.created_ts || 0) <= (req.sentTs || 0)) continue;                 // 只看申请之后的回复
        const txt = String(m.text || '');
        if (APPROVAL_OWN_MARKERS.some(k => txt.includes(k))) continue;
        const hasCode = txt.toUpperCase().includes(String(req.code).toUpperCase());
        if (!hasCode && !singlePending) continue;                               // 多条待审必须带编号，避免误配
        const d = parseZoneDecision(txt);
        if (d) return d;
    }
    return null;
}
// 轮询 Fernando 的 DM：一次读取，统一处理「换区」+「押金延期」两类待审申请
async function checkFernandoApprovals() {
    const zonePending = await dbAll("SELECT * FROM zone_change_requests WHERE status='pending'").catch(() => []);
    const depPending = await dbAll("SELECT * FROM deposit_defer_requests WHERE status='pending'").catch(() => []);
    const naPending = await dbAll("SELECT * FROM zone_applications WHERE status='pending'").catch(() => []);
    if (!zonePending.length && !depPending.length && !naPending.length) return;
    let raw;
    try { raw = await execDws(`message latest --vid ${ZONE_APPROVER.vchannel} --count 40 --output json`); }
    catch (e) { return; }  // 读取失败下次再试
    const msgs = (raw && Array.isArray(raw.messages)) ? raw.messages : (Array.isArray(raw) ? raw : []);
    const fromFernando = msgs
        .filter(m => String(m.uid) === String(ZONE_APPROVER.uid))
        .sort((a, b) => (a.created_ts || 0) - (b.created_ts || 0));
    const single = (zonePending.length + depPending.length + naPending.length) === 1;   // 仅一条待审时允许不带编号的回复
    for (const req of zonePending) {
        const d = matchApprovalDecision(req, fromFernando, single);
        if (d) await resolveZoneChange(req, d).catch(e => console.warn('换区审批处理失败:', e.message));
    }
    for (const req of depPending) {
        const d = matchApprovalDecision(req, fromFernando, single);
        if (d) await resolveDepositDefer(req, d).catch(e => console.warn('押金延期审批处理失败:', e.message));
    }
    for (const req of naPending) {
        const d = matchApprovalDecision(req, fromFernando, single);
        if (d) await resolveZoneApplication(req, d).catch(e => console.warn('开新区审批处理失败:', e.message));
    }
}
// 开新区申请审批落地：同意/拒绝 → 更新状态 + 通知提交人(RM/VM)，同意再抄送 Fernando
async function resolveZoneApplication(req, decision) {
    await dbRun('UPDATE zone_applications SET status=?, resolvedAt=? WHERE leadId=? AND status=?',
        [decision, new Date().toISOString(), req.leadId, 'pending']);
    const lead = await dbGet('SELECT companyName, vendorCode, handoverRM, vmName FROM leads WHERE id=?', [req.leadId]).catch(() => null);
    const vname = (lead && (lead.vendorCode || lead.companyName)) || ('#' + req.leadId);
    const targets = new Set();
    if (ZONE_TEST_REDIRECT) {
        targets.add(ZONE_TEST_REDIRECT);
    } else {
        if (lead) {
            const rmUid = findUidInGroup(lead.handoverRM, TEAM.rm) || findUidAnyGroup(lead.handoverRM);
            const vmUid = findUidInGroup(lead.vmName, TEAM.vm) || findUidAnyGroup(lead.vmName);
            const submitterUid = rmUid || vmUid;
            if (submitterUid) targets.add(submitterUid);
        }
        if (!targets.size) (TEAM.leader || []).forEach(p => targets.add(p.uid));  // 兜底
    }
    const route = `${req.city || '-'} / ${req.zone || '-'}`;
    if (decision === 'approved') {
        if (!ZONE_TEST_REDIRECT) targets.add(ZONE_APPROVER.uid);   // 同意结果抄送 Fernando
        const msg = `✅ 开新区申请已通过 / New Zone Application Approved [编号 ${req.code}]\n`
            + `Vendor: ${vname}\n开新区 / New zone: ${route}\n`
            + `已由 ${ZONE_APPROVER.name} 审批通过，可推进开区 / Approved — you may proceed with opening the zone.`;
        for (const uid of targets) await sendDChatNotification(msg, uid);
        logSystemEvent(req.leadId, `开新区申请（编号 ${req.code}）已通过 → 通知提交人 + Fernando`);
    } else {
        const msg = `❌ 开新区申请被拒 / New Zone Application Rejected [编号 ${req.code}]\n`
            + `Vendor: ${vname}\n开新区 / New zone: ${route}\n`
            + `已被 ${ZONE_APPROVER.name} 拒绝 / Rejected.`;
        for (const uid of targets) await sendDChatNotification(msg, uid);
        logSystemEvent(req.leadId, `开新区申请（编号 ${req.code}）被拒 → 通知提交人`);
    }
}
// 押金延期审批落地：同意 → 写 depositDdl + 通知 VM/RM + Fernando；拒绝 → 通知 VM/RM
async function resolveDepositDefer(req, decision) {
    await dbRun('UPDATE deposit_defer_requests SET status=?, resolvedAt=? WHERE id=? AND status=?',
        [decision, new Date().toISOString(), req.id, 'pending']);
    const lead = await dbGet('SELECT companyName, vendorCode, handoverRM, vmName FROM leads WHERE id=?', [req.leadId]).catch(() => null);
    const vname = (lead && (lead.vendorCode || lead.companyName)) || ('#' + req.leadId);
    const targets = new Set();
    if (ZONE_TEST_REDIRECT) {
        targets.add(ZONE_TEST_REDIRECT);            // 联调重定向
    } else {
        if (lead) {
            const rmUid = findUidInGroup(lead.handoverRM, TEAM.rm) || findUidAnyGroup(lead.handoverRM);
            const vmUid = findUidInGroup(lead.vmName, TEAM.vm) || findUidAnyGroup(lead.vmName);
            if (rmUid) targets.add(rmUid);
            if (vmUid) targets.add(vmUid);
        }
        if (!targets.size) (TEAM.leader || []).forEach(p => targets.add(p.uid));  // 兜底
    }
    if (decision === 'approved') {
        // 同意 → 标记押金缴纳 DDL（并记录已同意延期）
        await dbRun("UPDATE leads SET depositDdl=?, depositDeferAgreed='yes' WHERE id=?", [req.newDdl, req.leadId])
            .catch(e => console.warn('押金 DDL 写库失败:', e.message));
        if (!ZONE_TEST_REDIRECT) targets.add(ZONE_APPROVER.uid);   // 同意结果抄送审批人 Fernando
        const msg = `✅ 押金延期已同意 / Deposit Deferral Approved [编号 ${req.code}]\n`
            + `Vendor: ${vname}\n`
            + `押金缴纳 DDL / Deposit DDL: ${req.newDdl}` + (req.oldDdl ? `（原 / was ${req.oldDdl}）` : '') + `\n`
            + `已由 ${ZONE_APPROVER.name} 审批同意，请按新 DDL 跟进缴纳 / Please follow up by the new DDL.`;
        for (const uid of targets) await sendDChatNotification(msg, uid);
        logSystemEvent(req.leadId, `押金延期申请（编号 ${req.code}）已同意 → 押金DDL=${req.newDdl}，通知 VM/RM + Fernando`);
    } else {
        await dbRun("UPDATE leads SET depositDeferAgreed='no' WHERE id=?", [req.leadId]).catch(() => {});
        const msg = `❌ 押金延期申请被拒 / Deposit Deferral Rejected [编号 ${req.code}]\n`
            + `Vendor: ${vname}\n`
            + `申请延期至 / Requested: ${req.newDdl}\n`
            + `已被 ${ZONE_APPROVER.name} 拒绝，请按原 DDL ${req.oldDdl || '-'} 缴纳 / Rejected.`;
        for (const uid of targets) await sendDChatNotification(msg, uid);
        logSystemEvent(req.leadId, `押金延期申请（编号 ${req.code}）被拒 → 通知 VM/RM`);
    }
}
async function resolveZoneChange(req, decision) {
    await dbRun('UPDATE zone_change_requests SET status=?, resolvedAt=? WHERE id=? AND status=?',
        [decision, new Date().toISOString(), req.id, 'pending']);
    const lead = await dbGet('SELECT companyName, vendorCode, handoverRM, vmName FROM leads WHERE id=?', [req.leadId]).catch(() => null);
    const vname = (lead && (lead.vendorCode || lead.companyName)) || ('#' + req.leadId);
    const route = `${req.fromCity || '-'}/${req.fromZone || '-'} → ${req.toCity}/${req.toZone}`;
    if (decision === 'approved') {
        // 审批通过 → 把换后的 城市 / OP ZONE(可多选，逗号分隔) 写回 leads，前端自动刷新即生效
        await dbRun('UPDATE leads SET city=?, zone=? WHERE id=?', [req.toCity, req.toZone, req.leadId]).catch(e => console.warn('换区写库失败:', e.message));
        const msg = `✅ 换区申请已同意 / Zone Change Approved [编号 ${req.code}]\n`
            + `Vendor: ${vname}\n换区 / Route: ${route}\n`
            + `已由 ${ZONE_APPROVER.name} 审批同意，可进行排班调整 / Approved — you may proceed with scheduling.`;
        for (const uid of ZONE_SCHEDULE_NOTIFY_UIDS) await sendDChatNotification(msg, uid);   // leiyuyang + Rebeca
        logSystemEvent(req.leadId, `换区申请（编号 ${req.code}）已同意 → 写库(${req.toCity}/${req.toZone}) + 通知 leiyuyang + Rebeca 排班`);
    } else {
        const msg = `❌ 换区申请被拒 / Zone Change Rejected [编号 ${req.code}]\n`
            + `Vendor: ${vname}\n换区 / Route: ${route}\n`
            + `已被 ${ZONE_APPROVER.name} 拒绝 / Rejected.`;
        const targets = new Set();
        if (ZONE_TEST_REDIRECT) {
            targets.add(ZONE_TEST_REDIRECT);   // 联调重定向：拒绝通知也发到测试人
        } else {
            if (lead) {
                const rmUid = findUidInGroup(lead.handoverRM, TEAM.rm) || findUidAnyGroup(lead.handoverRM);
                const vmUid = findUidInGroup(lead.vmName, TEAM.vm) || findUidAnyGroup(lead.vmName);
                if (rmUid) targets.add(rmUid);
                if (vmUid) targets.add(vmUid);
            }
            if (!targets.size) (TEAM.leader || []).forEach(p => targets.add(p.uid));  // 兜底：无法解析 RM/VM 时通知 leader
        }
        for (const uid of targets) await sendDChatNotification(msg, uid);
        logSystemEvent(req.leadId, `换区申请（编号 ${req.code}）被拒 → 通知 RM/VM`);
    }
}

// ==================== 结算台账 HTML 导入 ====================
// 解析 vendor_settlement_*.html 内嵌的 const DATA={...}，按 vendorCode 覆盖更新 leads 的 settlement_* 字段。
// 每日运营数据：手动触发一次「从 Drive 拉取 Tracker-slot ach」（与每日自动同一逻辑）
app.post('/api/import/daily-ops-sync', requireEdit('vendor'), async (req, res) => {
    try {
        const r = await syncDailyOpsFromDrive();
        if (!r.ok) return res.json({ ok: false, error: r.error, code: r.code });
        res.json({ ok: true, message: `同步完成：命中 ${r.matched} 个 Vendor（${r.dateFrom}→${r.dateTo}，${r.days} 天）`, ...r });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

// 注：正则即可提取，无需 cheerio 依赖；multer 为磁盘存储（dest），故读 req.file.path 而非 req.file.buffer。
app.post('/api/import/settlement-html', requireEdit('vendor'), upload.single('file'), async (req, res) => {
    let tmpPath = null;
    try {
        if (!req.file) return res.json({ ok: false, error: '请上传 HTML 文件' });
        tmpPath = req.file.path;
        const html = fs.readFileSync(tmpPath, 'utf-8');

        const match = html.match(/const DATA=(\{[\s\S]*?\});?\s*(?:const|function|var|<\/script)/);
        if (!match) return res.json({ ok: false, error: '无法解析 HTML 数据，请确认文件格式正确' });

        let data;
        try { data = JSON.parse(match[1]); }
        catch (e) { return res.json({ ok: false, error: 'DATA 解析失败：' + e.message }); }

        const vendors = data.vendors;
        if (!Array.isArray(vendors) || vendors.length === 0) {
            return res.json({ ok: false, error: 'vendors 数据为空' });
        }

        const now = new Date().toISOString();
        let matched = 0, unmatched = 0;
        const unmatchedCodes = [];

        for (const v of vendors) {
            const code = v.code;
            if (!code) continue;
            // setWk 实际格式为 [周期, 金额]（如 ["0706-0712", -145562.44]），取近 8 周
            const setWk8 = (v.setWk || []).slice(0, 8).map(function (row) {
                if (!Array.isArray(row)) return null;
                const [week, amount] = row;
                return { week: String(week), amount: Number(amount) || 0 };
            }).filter(Boolean);

            const num = x => (x === null || x === undefined || x === '') ? null : (Number(x) || 0);
            const result = await dbRun(
                `UPDATE leads SET
                    settlement_debt = ?, settlement_mx_out = ?, settlement_mx_ovd7 = ?, settlement_mx_ovd30 = ?,
                    settlement_ovd7_rate = ?, settlement_ovd30_rate = ?, settlement_set_wk = ?, settlement_updated_at = ?
                 WHERE vendorCode = ?`,
                [num(v.debt), num(v.mx_out), num(v.mx_ovd7), num(v.mx_ovd30),
                 num(v.ovd7_rate), num(v.ovd30_rate), JSON.stringify(setWk8), now, code]
            );
            if (result.changes > 0) matched++;
            else { unmatched++; unmatchedCodes.push(code); }
        }

        res.json({
            ok: true, total: vendors.length, matched, unmatched,
            unmatchedCodes: unmatchedCodes.slice(0, 20),
            message: `导入完成：匹配更新 ${matched} 条，未匹配 ${unmatched} 条（Vendor Code 在系统中不存在）`,
            asOf: (data.meta && data.meta.asOf) || '未知'
        });
    } catch (e) {
        console.error('结算台账导入失败:', e);
        res.status(500).json({ ok: false, error: e.message });
    } finally {
        if (tmpPath) { try { fs.unlinkSync(tmpPath); } catch (e) { /* 已清理 */ } }
    }
});

// ==================== Vendor 运营看板：外部运营数据（待对接） ====================
// 订单量 / GMV / 在线时长 / 合规指标 来自外部运营系统，此处暂返回占位。
// 前端收到 data:null 时展示骨架屏 +「待对接运营数据」，欠款相关指标仍由系统内数据实时计算。
app.get('/api/vendor-stats/:vendorCode', async (req, res) => {
    // TODO: 对接外部运营系统后填入实际查询逻辑
    res.json({ ok: true, data: null, message: '运营数据待对接' });
});

// ==================== 跟进：评论 / 待办 ====================
// 某条线索的全部评论（时间倒序）
app.get('/api/comments/:recordId', async (req, res) => {
    try {
        const rows = await dbAll('SELECT * FROM comments WHERE recordId=? ORDER BY createdAt DESC, id DESC', [String(req.params.recordId)]);
        res.json({ ok: true, data: rows });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
// 新增评论
app.post('/api/comments', async (req, res) => {
    try {
        const { recordId, content, author, progressStatus } = req.body;
        if (!recordId || !content || !content.trim() || !author) return res.status(400).json({ ok: false, error: '缺少 recordId/content/author' });
        const createdAt = new Date().toISOString();
        const r = await dbRun('INSERT INTO comments (recordId, content, author, progressStatus, createdAt) VALUES (?,?,?,?,?)',
            [String(recordId), content.trim(), author, progressStatus || '', createdAt]);
        res.json({ ok: true, id: r.id, createdAt });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
// 某条线索的全部待办；不带 :recordId 的全量见下
app.get('/api/todos/:recordId', async (req, res) => {
    try {
        const rows = await dbAll('SELECT * FROM todos WHERE recordId=? ORDER BY done ASC, dueDate ASC, id DESC', [String(req.params.recordId)]);
        res.json({ ok: true, data: rows });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
// 全部待办（前端 loadRecords 一次性拉取，用于行角标 + 我的待办）
app.get('/api/todos', async (req, res) => {
    try {
        const rows = await dbAll('SELECT * FROM todos ORDER BY done ASC, dueDate ASC, id DESC');
        res.json({ ok: true, data: rows });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
// 新增待办
app.post('/api/todos', async (req, res) => {
    try {
        const { recordId, content, assignee, dueDate, createdBy } = req.body;
        if (!recordId || !content || !content.trim() || !assignee || !createdBy) return res.status(400).json({ ok: false, error: '缺少 recordId/content/assignee/createdBy' });
        const createdAt = new Date().toISOString();
        const r = await dbRun('INSERT INTO todos (recordId, content, assignee, dueDate, done, createdBy, createdAt) VALUES (?,?,?,?,0,?,?)',
            [String(recordId), content.trim(), assignee, dueDate || '', createdBy, createdAt]);
        res.json({ ok: true, id: r.id, createdAt });
        // 通知被指派人（fire-and-forget，不阻塞响应）
        notifyTodoAssigned({ recordId, content: content.trim(), assignee, dueDate: dueDate || '', createdBy }).catch(() => {});
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
// 更新待办（完成状态/内容/截止日期）
app.put('/api/todos/:id', async (req, res) => {
    try {
        const id = req.params.id;
        const allowed = ['content', 'assignee', 'dueDate', 'done'];
        const sets = [], vals = [];
        for (const k of allowed) if (req.body[k] !== undefined) { sets.push(k + '=?'); vals.push(req.body[k]); }
        if (req.body.done !== undefined) { sets.push('doneAt=?'); vals.push(Number(req.body.done) ? new Date().toISOString() : ''); }
        if (!sets.length) return res.json({ ok: true });
        vals.push(id);
        await dbRun('UPDATE todos SET ' + sets.join(',') + ' WHERE id=?', vals);
        res.json({ ok: true });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ---- 日期合法性校验（年份 2000-2100，空值放行）：防止直连接口写入非法日期 ----
function isValidOpDateBE(v) {
    if (v === undefined || v === null) return true;
    const s = String(v).trim();
    if (s === '') return true;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    if (!m) return false;
    const y = +m[1], mo = +m[2], d = +m[3];
    if (y < 2000 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return false;
    return !isNaN(new Date(s).getTime());
}
const DATE_FIELDS = ['plannedOperationDate', 'regFeeDdl', 'depositDdl', 'settlementRuleDate', 'regFeeDate', 'depositDate', 'firstOnline', 'endOf'];
function firstBadDate(body) {
    for (const f of DATE_FIELDS) {
        if (body && Object.prototype.hasOwnProperty.call(body, f) && !isValidOpDateBE(body[f])) return f;
    }
    return null;
}
// 高敏感字段（财务/Vendor 编码/采购/结算）：仅 ops/super 可写；bd 及未登录禁止
// 与前端 ROLES.bd.denyFields 一致，做后端二次校验，防直连接口绕过（x-admin-token → 会话角色）
const RESTRICTED_WRITE_FIELDS = ['vendorCode', 'vendorId', 'bankAccount', 'procurementStatus', 'settlementRuleDate'];
function restrictedViolation(body, role) {
    if (role === 'super' || role === 'ops') return null;   // 有权写敏感字段
    for (const f of RESTRICTED_WRITE_FIELDS) {
        if (body && Object.prototype.hasOwnProperty.call(body, f)) return f;
    }
    return null;
}

// 登记查重字段（与前端 checkDuplicate 一致；空值跳过）
const DUP_FIELDS = ['companyName', 'contactName', 'contactPhone', 'whatsapp', 'contactEmail'];

app.post('/api/records', async (req, res) => {
    try {
        const r = req.body;
        const badD = firstBadDate(r);
        if (badD) return res.status(400).json({ ok: false, error: '非法日期字段 ' + badD + '：年份须在 2000–2100' });
        // 后端查重：防直连接口绕过前端 /check-duplicate 插入重复数据
        const dups = [];
        for (const f of DUP_FIELDS) {
            const v = (r[f] || '').trim();
            if (!v) continue;
            const row = await dbGet(`SELECT COUNT(*) AS c FROM leads WHERE LOWER(${f})=LOWER(?)`, [v]).catch(() => null);
            if (row && row.c > 0) dups.push(f);
        }
        if (dups.length) return res.status(409).json({ ok: false, duplicates: dups, error: '重复字段: ' + dups.join(', ') });
        const ts = new Date().toLocaleString('zh-CN', { year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit' });
        const result = await dbRun(
            `INSERT INTO leads (vmName,supplierType,companyName,contactName,contactPhone,whatsapp,contactEmail,city,zone,entryFileLink,contractLink,plannedOperationDate,timestamp,surveyActivities,surveyCities,surveyMerchants,surveyCollabPeriod,surveyYearsIncorp,surveyYearsIndividual,surveyFleetSize,surveyHowFound) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            [r.vmName,r.supplierType,r.companyName,r.contactName,r.contactPhone,r.whatsapp,r.contactEmail,r.city,r.zone,r.entryFileLink,r.contractLink,r.plannedOperationDate||'',ts,
             r.surveyActivities||'',r.surveyCities||'',r.surveyMerchants||'',r.surveyCollabPeriod||'',r.surveyYearsIncorp||'',r.surveyYearsIndividual||'',r.surveyFleetSize||'',r.surveyHowFound||'']
        );
        res.json({ ok: true, id: result.id, timestamp: ts });
        // 提醒清单：新线索登记成功 → 通知所属 VM + leader
        notifyLeadRegistered(r.vmName, r.companyName);
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ==================== 公海资源（Public Leads Pool）====================
function publicTs() {
    return new Date().toLocaleString('zh-CN', { year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit' });
}
const PUBLIC_SRC_ZH = { Manual: '手动登记', GoogleSheet: '谷歌表格' };
// 新公海线索 → 通知负责人(Fernando/leader) 尽快分配
async function notifyPublicLeadNew(lead) {
    try {
        const msg = '🆕 新公海线索待分配 / New Public Lead\n'
            + '公司 / Company: ' + (lead.companyName || '-') + '\n'
            + '来源 / Source: ' + (PUBLIC_SRC_ZH[lead.lead_source] || lead.lead_source || '-') + '\n'
            + '城市 / City: ' + (lead.city || '-') + '\n'
            + '区域 / Zone: ' + (lead.zone || '-') + '\n'
            + '请尽快在「公海资源」中完成资源分配。 / Please assign this lead ASAP.';
        for (const p of (TEAM.leader || [])) await sendDChatNotification(msg, p.uid);
    } catch (e) { console.error('❌ 公海新线索通知失败:', e.message); }
}
// 公海线索已分配给某 VM → 通知该 VM 接收跟进
async function notifyPublicLeadAssigned(vmName, lead) {
    try {
        const uid = findUidAnyGroup(vmName);
        if (!uid) { console.warn('⚠️ 公海分配通知：未匹配到 VM uid，跳过 ->', vmName); return; }
        const msg = '📥 新线索已分配给你 / Lead Assigned to You\n'
            + '公司 / Company: ' + (lead.companyName || '-') + '\n'
            + '城市 / City: ' + (lead.city || '-') + '\n'
            + '区域 / Zone: ' + (lead.zone || '-') + '\n'
            + '请尽快在「线索追踪」中接收并开始跟进。 / Please receive and follow up in Lead Tracking.';
        await sendDChatNotification(msg, uid);
    } catch (e) { console.error('❌ 公海分配通知失败:', e.message); }
}
// 增量查重：公司名 + 邮箱 组合（两者都有则需同时匹配，缺一则按有的那个匹配）
async function publicLeadExists(companyName, contactEmail) {
    const cn=(companyName||'').trim().toLowerCase(), em=(contactEmail||'').trim().toLowerCase();
    if (!cn && !em) return false;
    let sql='SELECT COUNT(*) c FROM public_leads WHERE 1=1', p=[];
    if (cn){ sql+=' AND LOWER(companyName)=?'; p.push(cn); }
    if (em){ sql+=' AND LOWER(contactEmail)=?'; p.push(em); }
    const r=await dbGet(sql,p).catch(()=>null); return !!(r&&r.c>0);
}

// 拉取公海数据流
app.get('/api/public-leads', async (req, res) => {
    try { const rows = await dbAll('SELECT * FROM public_leads ORDER BY id DESC'); res.json({ ok:true, data: rows }); }
    catch (e) { res.status(500).json({ ok:false, error:e.message }); }
});

// 手动登记公海线索
app.post('/api/public-leads', async (req, res) => {
    try {
        const r = req.body || {};
        if (!r.companyName || !String(r.companyName).trim()) return res.status(400).json({ ok:false, error:'缺少公司名称' });
        const badD = firstBadDate(r); if (badD) return res.status(400).json({ ok:false, error:'非法日期字段 '+badD });
        if (await publicLeadExists(r.companyName, r.contactEmail)) return res.status(409).json({ ok:false, error:'公海库已存在该线索（公司+邮箱）' });
        const ts = publicTs();
        const result = await dbRun(
            `INSERT INTO public_leads (vmName,supplierType,companyName,contactName,contactPhone,whatsapp,contactEmail,city,zone,entryFileLink,contractLink,lead_source,timestamp) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            ['', r.supplierType||'', String(r.companyName).trim(), r.contactName||'', r.contactPhone||'', r.whatsapp||'', (r.contactEmail||'').toLowerCase(), r.city||'', r.zone||'', r.entryFileLink||'', '', 'Manual', ts]
        );
        res.json({ ok:true, id: result.id, timestamp: ts });
        // 新公海线索 → 通知负责人尽快分配
        notifyPublicLeadNew({ companyName: String(r.companyName).trim(), lead_source: 'Manual', city: r.city || '', zone: r.zone || '' });
    } catch (e) { res.status(500).json({ ok:false, error:e.message }); }
});

// 认领线索：从 public_leads 彻底移除 → 注入 leads（分派给该 VM，开启正常谈判生命周期）
app.post('/api/public-leads/:id/claim', async (req, res) => {
    try {
        const { id } = req.params;
        const vmName = ((req.body && req.body.vmName) || '').trim();
        if (!vmName) return res.status(400).json({ ok:false, error:'请指定认领的 VM' });
        const lead = await dbGet('SELECT * FROM public_leads WHERE id=?', [id]);
        if (!lead) return res.status(404).json({ ok:false, error:'公海线索不存在' });
        const ts = lead.timestamp || publicTs();   // 保留原登记时间
        const result = await dbRun(
            `INSERT INTO leads (vmName,supplierType,companyName,contactName,contactPhone,whatsapp,contactEmail,city,zone,entryFileLink,contractLink,timestamp) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
            [vmName, lead.supplierType||'', lead.companyName, lead.contactName||'', lead.contactPhone||'', lead.whatsapp||'', lead.contactEmail||'', lead.city||'', lead.zone||'', lead.entryFileLink||'', '', ts]
        );
        await dbRun('DELETE FROM public_leads WHERE id=?', [id]);
        logSystemEvent(result.id, `公海分配：${lead.companyName} 分配给 ${vmName}，进入线索追踪`);
        res.json({ ok:true, id: result.id });
        // 分配完成 → 通知该 VM 接收并跟进
        notifyPublicLeadAssigned(vmName, lead);
    } catch (e) { res.status(500).json({ ok:false, error:e.message }); }
});

// 手动触发 Google Sheet 同步
app.post('/api/public-leads/sync', async (req, res) => {
    try { const r = await syncPublicLeadsFromSheet(); res.json(r); }
    catch (e) { res.status(500).json({ ok:false, error:e.message }); }
});

// ---- Google Sheet 同步：仅提取「Independent」行 → 增量灌入公海池 ----
const PUBLIC_SHEET_ID = '11bPDKRwuShks-NK_ltSN6sXUp2w4pbv8CwLYfMSvdp0';
const PUBLIC_SHEET_GID = '1811852318';
const SHEET_ALIASES = {
    companyName: ['company','company name','empresa','公司','公司名称','supplier','supplier name'],
    contactName: ['contact','contact name','name','contacto','联系人','联系人姓名'],
    contactPhone: ['phone','tel','telephone','telefono','teléfono','电话','联系电话','contact phone'],
    whatsapp: ['whatsapp','wa'],
    contactEmail: ['email','e-mail','correo','邮箱','联系人邮箱'],
    city: ['city','ciudad','城市'],
    zone: ['zone','op zone','区域','zona'],
    supplierType: ['type','supplier type','供应商类型','tipo']
};
// 极简 CSV 解析（支持引号、逗号、换行、转义双引号）
function parseCsv(text) {
    const rows=[]; let row=[], cur='', q=false;
    for (let i=0;i<text.length;i++){ const c=text[i];
        if (q){ if (c==='"'){ if (text[i+1]==='"'){ cur+='"'; i++; } else q=false; } else cur+=c; }
        else { if (c==='"') q=true; else if (c===','){ row.push(cur); cur=''; } else if (c==='\n'){ row.push(cur); rows.push(row); row=[]; cur=''; } else if (c!=='\r') cur+=c; }
    }
    if (cur.length||row.length){ row.push(cur); rows.push(row); }
    return rows;
}
function mapHeaderIdx(header) {
    const norm = header.map(h => String(h||'').trim().toLowerCase());
    const idx = {};
    for (const [field, al] of Object.entries(SHEET_ALIASES)) idx[field] = norm.findIndex(h => al.includes(h));
    return idx;
}
async function syncPublicLeadsFromSheet() {
    const url = `https://docs.google.com/spreadsheets/d/${PUBLIC_SHEET_ID}/export?format=csv&gid=${PUBLIC_SHEET_GID}`;
    let text;
    try {
        const resp = await fetch(url, { redirect:'follow' });
        const ctype = resp.headers.get('content-type') || '';
        if (!resp.ok || ctype.includes('text/html')) {
            console.warn('⚠️ 公海同步：Google Sheet 不可公开访问（需共享为"知道链接者可查看"或发布到网页）。HTTP', resp.status);
            return { ok:false, error:'Google Sheet 不可公开访问（HTTP '+resp.status+'）。请将其共享为"任何知道链接的人可查看"后重试', fetched:0, inserted:0, skipped:0 };
        }
        text = await resp.text();
    } catch (e) {
        console.warn('⚠️ 公海同步失败：', e.message);
        return { ok:false, error:'拉取 Google Sheet 失败：'+e.message, fetched:0, inserted:0, skipped:0 };
    }
    const rows = parseCsv(text).filter(r => r.some(c => String(c||'').trim()!==''));
    if (rows.length < 2) return { ok:true, fetched:0, inserted:0, skipped:0, note:'表格为空' };
    const idx = mapHeaderIdx(rows[0]);
    const get = (r, f) => idx[f] >= 0 ? String(r[idx[f]]||'').trim() : '';
    let fetched=0, inserted=0, skipped=0;
    for (let i=1;i<rows.length;i++) {
        const r = rows[i];
        // 仅提取「Independent」行（任一单元格含 independent，大小写不敏感）
        if (!r.some(c => String(c||'').toLowerCase().includes('independent'))) continue;
        const companyName = get(r,'companyName');
        const contactEmail = get(r,'contactEmail').toLowerCase();
        if (!companyName && !contactEmail) continue;
        fetched++;
        if (await publicLeadExists(companyName, contactEmail)) { skipped++; continue; }
        try {
            await dbRun(
                `INSERT INTO public_leads (vmName,supplierType,companyName,contactName,contactPhone,whatsapp,contactEmail,city,zone,entryFileLink,contractLink,lead_source,timestamp) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
                ['', get(r,'supplierType'), companyName||'(未命名)', get(r,'contactName'), get(r,'contactPhone'), get(r,'whatsapp'), contactEmail, get(r,'city'), get(r,'zone'), '', '', 'GoogleSheet', publicTs()]
            );
            inserted++;
            // 新公海线索（同步） → 通知负责人尽快分配
            notifyPublicLeadNew({ companyName: companyName || '(未命名)', lead_source: 'GoogleSheet', city: get(r,'city'), zone: get(r,'zone') });
        } catch (e) { console.warn('公海插入失败:', e.message); }
    }
    console.log(`✅ 公海同步：Independent 命中 ${fetched}，新增 ${inserted}，跳过(已存在) ${skipped}`);
    return { ok:true, fetched, inserted, skipped };
}

app.put('/api/records/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const badD = firstBadDate(req.body);
        if (badD) return res.status(400).json({ ok: false, error: '非法日期字段 ' + badD + '：年份须在 2000–2100' });
        const rolePut = sessionRole(req.headers['x-admin-token'] || req.query.token);
        const rvPut = restrictedViolation(req.body, rolePut);
        if (rvPut) return res.status(403).json({ ok: false, error: '无权修改敏感字段 ' + rvPut + '（需运营/超级管理员）' });
        const fields = Object.keys(req.body); const values = Object.values(req.body);
        // 审计：记录财务/DDL 等字段的变更（含操作角色）
        const auditPrevPut = await dbGet('SELECT ' + Object.keys(AUDIT_FIELDS).join(',') + ' FROM leads WHERE id=?', [id]).catch(() => null);
        await dbRun(`UPDATE leads SET ${fields.map(f=>`${f}=?`).join(',')}, updated_at=CURRENT_TIMESTAMP WHERE id=?`, [...values, id]);
        res.json({ ok: true });
        logFieldChanges(id, auditPrevPut, req.body, rolePut);
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.post('/api/check-duplicate', async (req, res) => {
    try {
        const dups = [];
        for (const [f,v] of Object.entries(req.body.fields)) {
            if (!v?.trim()) continue;
            const r = await dbGet(`SELECT COUNT(*) as c FROM leads WHERE LOWER(${f})=LOWER(?)`, [v.trim()]);
            if (r.c > 0) dups.push(f);
        }
        res.json({ ok: true, duplicates: dups, isDuplicate: dups.length > 0 });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// 邮箱域名 MX 记录校验（辅助提示，非强制拦截；用 Node 内置 dns，无第三方依赖）
app.post('/api/validate-email', async (req, res) => {
    const { email } = req.body || {};
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim())) {
        return res.json({ ok: true, valid: false, reason: '邮箱格式不正确' });
    }
    const domain = String(email).trim().split('@')[1].toLowerCase();
    // 有 A/AAAA 记录即视为域名存在、可按 RFC5321 隐式 MX 收件
    const hasA = async () => { try { await dns.resolve(domain); return true; } catch (_) { return false; } };
    try {
        const mx = await dns.resolveMx(domain);
        if (mx && mx.length > 0) return res.json({ ok: true, valid: true, domain });
        // 无 MX：回退查 A 记录（很多有效域名靠 A 记录收件）
        return res.json({ ok: true, valid: await hasA(), domain, note: 'implicit-mx' });
    } catch (e) {
        // 关键修复：仅当域名「确实不存在」(NXDOMAIN) 才判无效；
        // 其它 DNS 错误（SERVFAIL/超时/网络抖动/企业网拦截 MX 查询）不再误判为无效邮箱。
        if (e && (e.code === 'ENOTFOUND' || e.code === 'NXDOMAIN' || e.code === 'ENODATA')) {
            return res.json({ ok: true, valid: await hasA(), domain, reason: '该域名无法接收邮件，请确认邮箱是否正确', note: 'a-fallback' });
        }
        // 临时性 DNS 错误 → 放行（宁可不拦，也不误伤真实可用邮箱）
        return res.json({ ok: true, valid: true, domain, note: 'dns-error-passthrough', warn: (e && e.code) || 'unknown' });
    }
});

app.post('/api/update-progress', async (req, res) => {
    try {
        const { id, negotiationProgress, progressTimestamp } = req.body;
        if (!id || !negotiationProgress) return res.status(400).json({ ok: false, error: '缺少id或negotiationProgress' });
        let ts = progressTimestamp || '';
        if (negotiationProgress === 'Contract Signed' && !ts) ts = new Date().toLocaleString('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'});
        const prev = await dbGet('SELECT negotiationProgress FROM leads WHERE id=?', [id]).catch(() => null);
        await dbRun('UPDATE leads SET negotiationProgress=?, progressTimestamp=?, updated_at=CURRENT_TIMESTAMP WHERE id=?', [negotiationProgress, ts, id]);
        res.json({ ok: true });
        runNotifyRules(id, negotiationProgress, prev && prev.negotiationProgress);
        if (prev && prev.negotiationProgress !== negotiationProgress) logSystemEvent(id, `进度更新：${prev.negotiationProgress || '-'} → ${negotiationProgress}`);
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// 更新合同流程号(CAS)
app.post('/api/update-cas', async (req, res) => {
    try {
        const { id, casNumber } = req.body;
        if (!id) return res.status(400).json({ ok: false, error: '缺少id' });
        await dbRun('UPDATE leads SET casNumber=?, updated_at=CURRENT_TIMESTAMP WHERE id=?', [casNumber || '', id]);
        res.json({ ok: true });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// 入驻文件链接提交（Contract Requested 时触发）
app.post('/api/update-entry-file', async (req, res) => {
    try {
        const { id, entryFileLink, negotiationProgress, fileAudit } = req.body;
        if (!id) return res.status(400).json({ ok: false, error: '缺少id' });
        const prevEf = await dbGet('SELECT negotiationProgress FROM leads WHERE id=?', [id]).catch(() => null);
        await dbRun('UPDATE leads SET entryFileLink=?, fileAudit=?, negotiationProgress=?, updated_at=CURRENT_TIMESTAMP WHERE id=?',
            [entryFileLink || '', fileAudit || 'pending', negotiationProgress || '', id]);
        res.json({ ok: true });
        // 提醒清单：谈判进度更新到 Contract Requested → 通知 Andrea(693992)
        runNotifyRules(id, negotiationProgress, prevEf && prevEf.negotiationProgress);
        if (prevEf && prevEf.negotiationProgress !== negotiationProgress && negotiationProgress) logSystemEvent(id, `进度更新：${prevEf.negotiationProgress || '-'} → ${negotiationProgress}`);
        // DChat 通知：入驻文件提交后提醒审核
        if (entryFileLink) {
            const record = await dbGet('SELECT * FROM leads WHERE id=?', [id]);
            if (record) {
                const msg = '📎 入驻文件提交提醒 / Entry File Submitted\nVM: ' + (record.vmName || '-') + '\n公司 / Company: ' + (record.companyName || '-') + '\n入驻文件链接 / Entry file: ' + entryFileLink + '\n请及时审核入驻文件 / Please review the entry file promptly.';
                sendDChatNotification(msg);
            }
        }
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// 文件审核驳回 → 用驳回原因 + 线索信息 DChat 通知该线索对应 VM（找不到 VM 则兜底通知 leader，避免遗漏）
app.post('/api/notify/file-rejected', async (req, res) => {
    try {
        const { id, reason } = req.body;
        if (!id) return res.status(400).json({ ok: false, error: '缺少id' });
        const record = await dbGet('SELECT * FROM leads WHERE id=?', [id]);
        if (!record) return res.status(404).json({ ok: false, error: '记录不存在' });
        const msg = '❌ 文件审核驳回 / File Audit Rejected\n'
            + 'VM: ' + (record.vmName || '-') + '\n'
            + '公司 / Company: ' + (record.companyName || '-') + '\n'
            + '联系人 / Contact: ' + (record.contactName || '-') + '\n'
            + '入驻文件 / Entry file: ' + (record.entryFileLink || '-') + '\n'
            + '驳回原因 / Reason: ' + (reason || '-') + '\n'
            + '请尽快修改并重新提交入驻文件。 / Please revise and resubmit the entry file ASAP.';
        // 线索对应人员（vmName）可能落在 VM 或 RM 组，跨组解析；找不到才兜底 leader，避免遗漏
        const uid = findUidAnyGroup(record.vmName);
        let notified = false;
        if (uid) { notified = await sendDChatNotification(msg, uid); }
        else { for (const p of (TEAM.leader || [])) await sendDChatNotification(msg, p.uid); }
        logSystemEvent(id, `文件审核驳回：${reason || '-'}`);
        res.json({ ok: true, notified });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});


// 入驻跟进字段更新
app.post('/api/update-onboarding', async (req, res) => {
    try {
        const { id, reactivate, ...fields } = req.body;
        const badD = firstBadDate(req.body);
        if (badD) return res.status(400).json({ ok: false, error: '非法日期字段 ' + badD + '：年份须在 2000–2100' });
        const role = sessionRole(req.headers['x-admin-token'] || req.query.token);
        const rvOnb = restrictedViolation(req.body, role);
        if (rvOnb) return res.status(403).json({ ok: false, error: '无权修改敏感字段 ' + rvOnb + '（需运营/超级管理员）' });
        const allowed = ['period','mark','fileAudit','regFeeAmount','regFeeDdl','depositAmount','depositDdl','vendorCode','vendorId','bankAccount','regFeeStatus','regFeeDate','depositStatus','depositDate','procurementStatus','settlementRuleDate','regFeeDeferAgreed','depositDeferAgreed','vendorCodeFilledAt','vendorIdFilledAt','bankAccountFilledAt','procurementFilledAt','negotiationProgress','progressTimestamp','reactivatedAt','reactivateCount','vendorActive','contractRequestedAt','contractSentAt','fileAuditRequestedAt','fileAuditDoneAt','activatedAt','slaPausedMs','fileAuditRejectedAt'];
        // 审计：先取变更前的财务/DDL 旧值（同时用于判断缴费状态跳变 → 自动补记缴费日期）
        const auditPrev = await dbGet('SELECT ' + Object.keys(AUDIT_FIELDS).join(',') + ',regFeeDate,depositDate FROM leads WHERE id=?', [id]).catch(() => null);
        // 缴费日期自动补记：状态首次变为「已缴」且日期为空时写入今日（供"每周缴纳"折线图统计）
        const feeToday = new Date().toISOString().slice(0, 10);
        const wasPaid = (v) => v === 'paid';
        const hasVal = (v) => v != null && String(v).trim() !== '';
        if (fields.regFeeStatus === 'paid' && fields.regFeeDate === undefined && auditPrev && !wasPaid(auditPrev.regFeeStatus) && !hasVal(auditPrev.regFeeDate)) fields.regFeeDate = feeToday;
        if (fields.depositStatus === 'paid' && fields.depositDate === undefined && auditPrev && !wasPaid(auditPrev.depositStatus) && !hasVal(auditPrev.depositDate)) fields.depositDate = feeToday;
        const sets = []; const vals = [];
        for (const k of allowed) {
            if (fields[k] !== undefined) { sets.push(k + '=?'); vals.push(fields[k]); }
        }
        if (sets.length === 0) return res.json({ ok: true });
        vals.push(id);
        await dbRun('UPDATE leads SET ' + sets.join(',') + ', updated_at=CURRENT_TIMESTAMP WHERE id=?', vals);
        logFieldChanges(id, auditPrev, fields, role);
        // 流失唤醒：记录日志（DB 已通过 reactivatedAt/reactivateCount 打标）
        if (reactivate) {
            const lead = await dbGet('SELECT companyName, vmName FROM leads WHERE id=?', [id]).catch(() => null);
            console.log(`🔄 线索唤醒 (Reactivate): id=${id} 公司=${lead?.companyName || '-'} VM=${lead?.vmName || '-'} 第${fields.reactivateCount || '?'}次 @ ${fields.reactivatedAt || ''} → 谈判进度=${fields.negotiationProgress || 'NDA Send'}`);
        }
        res.json({ ok: true });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.post('/api/update-contract', async (req, res) => {
    try {
        const { id, contractLink, negotiationProgress, progressTimestamp, activatedAt } = req.body;
        const prevC = await dbGet('SELECT negotiationProgress, activatedAt FROM leads WHERE id=?', [id]).catch(() => null);
        // 首次激活时间：仅在尚未设置过时写入（永不被后续覆盖/清除）
        const actTs = (prevC && prevC.activatedAt && String(prevC.activatedAt).trim()) ? prevC.activatedAt : (activatedAt || '');
        await dbRun('UPDATE leads SET contractLink=?, negotiationProgress=?, progressTimestamp=?, activatedAt=?, updated_at=CURRENT_TIMESTAMP WHERE id=?', [contractLink, negotiationProgress, progressTimestamp||'', actTs, id]);
        res.json({ ok: true });
        runNotifyRules(id, negotiationProgress, prevC && prevC.negotiationProgress);
        if (prevC && prevC.negotiationProgress !== negotiationProgress && negotiationProgress) logSystemEvent(id, `进度更新：${prevC.negotiationProgress || '-'} → ${negotiationProgress}`);
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.post('/api/handover/update', async (req, res) => {
    try {
        const { id, plannedOperationDate, handoverRM } = req.body;
        if (!isValidOpDateBE(plannedOperationDate)) return res.status(400).json({ ok: false, error: '非法计划运营日期：年份须在 2000–2100' });
        const prevH = await dbGet('SELECT handoverRM FROM leads WHERE id=?', [id]).catch(() => null);
        await dbRun('UPDATE leads SET plannedOperationDate=?, handoverRM=?, handoverNotified=0, updated_at=CURRENT_TIMESTAMP WHERE id=?', [plannedOperationDate||'', handoverRM||'', id]);
        res.json({ ok: true });
        // 提醒清单：交接RM 新分配（非空且与原值不同）→ 通知 RM 本人 + leader
        const newRM = (handoverRM || '').trim();
        if (newRM && newRM !== ((prevH && prevH.handoverRM) || '').trim()) notifyHandoverAssigned(id);
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.post('/api/handover/check', (req, res) => {
    // 立即响应，检查+发送（含重试退避）在后台跑，避免瞬时失败重试拖慢接口
    res.json({ ok: true });
    checkHandoverDeadlines().catch(e => console.error('❌ 交接检查失败:', e.message));
});

app.post('/api/dchat/test', async (req, res) => {
    try {
        const sent = await sendDChatNotification('🔔 测试通知 / Test Notification\nBD登记系统 DChat 通知功能正常工作\nBD Registration System DChat notifications are working.');
        res.json({ ok: sent, message: sent ? '测试通知发送成功' : '发送失败，请检查DCHAT_NOTIFY_GROUP配置' });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.get('/api/dchat/status', (req, res) => {
    const notifyUser = process.env.DCHAT_NOTIFY_USER || '663002';
    res.json({ ok: true, configured: true, target: `uid:${notifyUser} (程梦兰 Rebeca Cheng)` });
});

// ==================== Cooper 表格导入公海线索（测试） ====================
app.post('/api/import/cooper', requireEdit('leads'), async (req, res) => {
    try {
        const resourceId = '2208513721486';
        const raw = await execDws(`sheet fetch ${resourceId} --range "工作表1" --output json`);

        // dws sheet fetch 返回二维数组 [[header...], [row1...], ...]
        let rows;
        if (Array.isArray(raw)) {
            rows = raw;
        } else if (raw && Array.isArray(raw.rows)) {
            rows = raw.rows;
        } else {
            return res.json({ ok: false, error: 'Cooper 表格数据格式异常，请检查表格是否可访问' });
        }

        if (!rows || rows.length < 2) {
            return res.json({ ok: false, error: 'Cooper 表格数据为空或仅含表头' });
        }

        const headers = rows[0].map(h => String(h || '').trim());

        // 字段映射：Cooper 列名 → 系统字段
        const records = rows.slice(1).map(row => {
            const obj = {};
            headers.forEach((h, i) => { obj[h] = row[i] !== undefined ? String(row[i] || '') : ''; });
            return obj;
        });

        const mapped = records.map(r => ({
            vmName:        r['VM姓名'] || r['VM'] || '',
            companyName:   r['Company Name'] || r['公司名称'] || r['公司'] || r['Company'] || '',
            contactName:   r['Contect Person'] || r['联系人姓名'] || r['联系人'] || r['Contact'] || '',
            contactPhone:  r['Contact Phone'] || r['Contact Phone '] || r['联系人电话'] || r['电话'] || r['Phone'] || '',
            whatsapp:      r['WhatsApp'] || r['whatsapp'] || '',
            contactEmail:  (r['联系人邮箱'] || r['邮箱'] || r['Email'] || '').toLowerCase(),
            city:          r['City'] || r['城市'] || r['计划运营城市'] || '',
            zone:          r['OP.ZONE'] || r['区域'] || r['计划运营区域'] || r['Zone'] || '',
            supplierType:  r['Type'] || r['供应商类型'] || r['类型'] || '',
        })).filter(r => r.companyName || r.contactPhone || r.contactEmail);

        if (!mapped.length) {
            return res.json({ ok: false, error: '未解析到有效数据（缺少公司名称/电话/邮箱）' });
        }

        // 去重 + 批量插入
        const duplicates = [];
        let inserted = 0;
        for (const r of mapped) {
            if (await publicLeadExists(r.companyName, r.contactEmail)) {
                duplicates.push({ companyName: r.companyName, reason: '公海已存在' });
                continue;
            }
            try {
                await dbRun(
                    `INSERT INTO public_leads (vmName,supplierType,companyName,contactName,contactPhone,whatsapp,contactEmail,city,zone,entryFileLink,contractLink,lead_source,timestamp)
                     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
                    [r.vmName, r.supplierType, r.companyName, r.contactName, r.contactPhone, r.whatsapp, r.contactEmail, r.city, r.zone, '', '', 'Cooper', publicTs()]
                );
                inserted++;
                // 新公海线索 → 通知负责人尽快分配
                notifyPublicLeadNew({ companyName: r.companyName, lead_source: 'Cooper', city: r.city, zone: r.zone });
            } catch (e) { console.warn('Cooper导入插入失败:', e.message); }
        }

        res.json({
            ok: true,
            total: mapped.length,
            inserted,
            duplicates: duplicates.length,
            duplicateList: duplicates.slice(0, 20),
            message: `导入完成：成功 ${inserted} 条，跳过重复 ${duplicates.length} 条`
        });
    } catch (e) {
        console.error('Cooper 导入失败:', e);
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.post('/api/import/excel-upload', requireEdit('leads'), upload.single('file'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ ok: false, error: '未上传文件' });
        const { importExcel } = require('./import-excel');
        const results = await importExcel(req.file.path);
        // Clean up temp file
        try { fs.unlinkSync(req.file.path); } catch(e) {}
        res.json({ ok: true, data: results });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ==================== Vendor 清单 导入/导出 ====================
// 判断是否为 Vendor 记录（与前端 isVendorRecord / isVendorFlowComplete / hasActivated 完全一致：
// vendor_import 历史导入始终保留；新线索须走完整流程——已激活 + 注册费已缴 + 结算规则生效日已到）
function vendorHasActivated(r) {
    if (!r) return false;
    if (r.source === 'vendor_import') return true;
    if (r.negotiationProgress === 'Contract Signed') return true;
    return !!(r.activatedAt && String(r.activatedAt).trim());
}
function isVendorFlowCompleteBE(r) {
    if (!r || !vendorHasActivated(r)) return false;
    if (r.regFeeStatus !== 'paid') return false;
    if (!r.settlementRuleDate) return false;
    const dt = new Date(r.settlementRuleDate);
    if (isNaN(dt.getTime())) return false;
    dt.setHours(0, 0, 0, 0);
    const today = new Date(); today.setHours(0, 0, 0, 0);
    return dt <= today;
}
function isVendorRow(r) {
    if (r.source === 'vendor_import') return true;
    return isVendorFlowCompleteBE(r);
}

// 更新「是否活跃」（手动维护，无需管理员登录）
app.post('/api/vendors/active', async (req, res) => {
    try {
        const { id, vendorActive } = req.body;
        if (!id) return res.status(400).json({ ok: false, error: '缺少id' });
        // 「已冻结」仅登录管理员可设置（活跃/不活跃 所有人可改）
        if (vendorActive === 'frozen' && !sessionRole(req.headers['x-admin-token'] || req.query.token)) {
            return res.status(403).json({ ok: false, error: '仅管理员可将 Vendor 设为已冻结 / Only admins can set Frozen' });
        }
        const v = ['active', 'inactive', 'frozen'].includes(vendorActive) ? vendorActive : '';
        await dbRun('UPDATE leads SET vendorActive=?, updated_at=CURRENT_TIMESTAMP WHERE id=?', [v, id]);
        res.json({ ok: true });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// 上传历史 Vendor 清单（按表头识别字段，写入数据库）
app.post('/api/vendors/import', requireEdit('vendor'), upload.single('file'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ ok: false, error: '未上传文件' });
        const { importVendors } = require('./import-vendors');
        const results = await importVendors(req.file.path);
        try { fs.unlinkSync(req.file.path); } catch (e) {}
        console.log(`📥 Vendor 清单导入: 总${results.total} 成功${results.imported} 跳过${results.skipped} 错误${results.errors.length}`);
        res.json({ ok: true, data: results });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// 下载 Vendor 清单（同时作为上传模板）
// ==================== 下载 Excel 多语言（表头/取值随前端界面语言）====================
function dlLang(req) { const l = req.query.lang; return ['zh', 'en', 'es'].includes(l) ? l : 'zh'; }
const DL_WS = { leads: { zh: 'BD登记系统', en: 'BD Registration', es: 'Registro BD' }, vendor: { zh: 'Vendor清单', en: 'Vendor List', es: 'Lista de Vendors' } };
const DL_YESNO = { zh: ['是', '否'], en: ['Yes', 'No'], es: ['Sí', 'No'] };
const DL_ACTIVE = { zh: { active: '活跃', frozen: '已冻结', inactive: '不活跃' }, en: { active: 'Active', frozen: 'Frozen', inactive: 'Inactive' }, es: { active: 'Activo', frozen: 'Congelado', inactive: 'Inactivo' } };
const DL_PROC = { zh: { pending: '待处理', in_progress: '进行中', completed: '已完成' }, en: { pending: 'Pending', in_progress: 'In progress', completed: 'Completed' }, es: { pending: 'Pendiente', in_progress: 'En progreso', completed: 'Completado' } };
const DL_PAY = { zh: { paid: '已缴', unpaid: '未缴' }, en: { paid: 'Paid', unpaid: 'Unpaid' }, es: { paid: 'Pagado', unpaid: 'No pagado' } };

const VENDOR_COLS = [['active', 10], ['city', 10], ['vendorCode', 16], ['vendorId', 16], ['vmName', 14], ['handoverRM', 12], ['zone', 14], ['companyName', 24], ['contactName', 16], ['contactPhone', 16], ['contactEmail', 24], ['casNumber', 18], ['contractStatus', 16], ['docLink', 30], ['bankAccount', 18], ['procurement', 12], ['signupStatus', 14], ['depositStatus', 14]];
const VENDOR_LABELS = {
  zh: { active: '是否活跃', city: '城市', vendorCode: 'Vendor Code', vendorId: 'Vendor ID', vmName: '初登记VM', handoverRM: '交接RM', zone: 'OP Zone', companyName: '供应商名称', contactName: '联系人', contactPhone: '联系人电话', contactEmail: '邮箱', casNumber: '合同流程号(CAS)', contractStatus: '合同状态', docLink: '文档链接', bankAccount: '银行账号', procurement: '采购', signupStatus: '注册费状态', depositStatus: '押金状态' },
  en: { active: 'Active', city: 'City', vendorCode: 'Vendor Code', vendorId: 'Vendor ID', vmName: 'VM', handoverRM: 'Handover RM', zone: 'OP Zone', companyName: 'Supplier Name', contactName: 'Contact Name', contactPhone: 'Contact Phone', contactEmail: 'E-Mail', casNumber: 'Contract No.(CAS)', contractStatus: 'Contract Status', docLink: 'Doc Link', bankAccount: 'Bank Account', procurement: 'Procurement', signupStatus: 'Sign up Status', depositStatus: 'Deposit Status' },
  es: { active: 'Activo', city: 'Ciudad', vendorCode: 'Vendor Code', vendorId: 'Vendor ID', vmName: 'VM', handoverRM: 'RM de Traspaso', zone: 'OP Zone', companyName: 'Nombre Proveedor', contactName: 'Contacto', contactPhone: 'Teléfono', contactEmail: 'Correo', casNumber: 'N.º de Contrato (CAS)', contractStatus: 'Estado Contrato', docLink: 'Enlace Doc', bankAccount: 'Cuenta Bancaria', procurement: 'Compras', signupStatus: 'Estado Sign up fee', depositStatus: 'Estado Depósito' }
};
const LEADS_COLS = [['id', 8], ['vmName', 15], ['supplierType', 14], ['companyName', 20], ['contactName', 15], ['contactPhone', 15], ['whatsapp', 18], ['contactEmail', 22], ['city', 14], ['zone', 14], ['timestamp', 20], ['edited', 12], ['entryFileLink', 25], ['contractLink', 25], ['negotiationProgress', 18], ['fileAudit', 12], ['casNumber', 18], ['progressTimestamp', 20], ['comment', 20], ['plannedOperationDate', 16], ['handoverRM', 12], ['handoverNotified', 12], ['period', 10], ['vendorCode', 14], ['vendorId', 14], ['bankAccount', 18], ['regFeeAmount', 12], ['regFeeStatus', 12], ['regFeeDdl', 14], ['regFeeDeferAgreed', 14], ['depositAmount', 12], ['depositStatus', 12], ['depositDdl', 14], ['depositDeferAgreed', 14], ['procurementStatus', 12], ['settlementRuleDate', 14]];
const LEADS_LABELS = {
  zh: { id: '序号', vmName: 'VM姓名', supplierType: '供应商类型', companyName: '公司名称', contactName: '联系人姓名', contactPhone: '联系人电话', whatsapp: 'WhatsApp', contactEmail: '联系人邮箱', city: '计划运营城市', zone: '计划运营区域', timestamp: '登记时间', edited: '是否已修改', entryFileLink: '入驻文件链接', contractLink: '合同链接', negotiationProgress: '谈判进度', fileAudit: '文件审核', casNumber: '合同流程号(CAS)', progressTimestamp: '进度更新时间', comment: '评论', plannedOperationDate: '计划运营日期', handoverRM: '交接RM', handoverNotified: '是否已通知', period: 'Period', vendorCode: 'Vendor Code', vendorId: 'Vendor ID', bankAccount: '银行账号', regFeeAmount: '注册费金额', regFeeStatus: '注册费状态', regFeeDdl: '注册费DDL', regFeeDeferAgreed: '注册费是否同意延期', depositAmount: '押金金额', depositStatus: '押金状态', depositDdl: '押金DDL', depositDeferAgreed: '押金是否同意延期', procurementStatus: '采购注册', settlementRuleDate: '结算规则生效' },
  en: { id: 'No.', vmName: 'VM Name', supplierType: 'Supplier Type', companyName: 'Company', contactName: 'Contact Name', contactPhone: 'Contact Phone', whatsapp: 'WhatsApp', contactEmail: 'Email', city: 'Operation City', zone: 'Operation Zone', timestamp: 'Registered At', edited: 'Edited', entryFileLink: 'Entry File Link', contractLink: 'Contract Link', negotiationProgress: 'Negotiation Progress', fileAudit: 'File Audit', casNumber: 'Contract No.(CAS)', progressTimestamp: 'Progress Updated', comment: 'Comment', plannedOperationDate: 'Planned Operation Date', handoverRM: 'Handover RM', handoverNotified: 'Notified', period: 'Period', vendorCode: 'Vendor Code', vendorId: 'Vendor ID', bankAccount: 'Bank Account', regFeeAmount: 'Sign up Fee Amount', regFeeStatus: 'Sign up Fee Status', regFeeDdl: 'Sign up Fee DDL', regFeeDeferAgreed: 'Sign up Fee Deferred', depositAmount: 'Deposit Amount', depositStatus: 'Deposit Status', depositDdl: 'Deposit DDL', depositDeferAgreed: 'Deposit Deferred', procurementStatus: 'Procurement', settlementRuleDate: 'Settlement Rule Date' },
  es: { id: 'N.º', vmName: 'Nombre VM', supplierType: 'Tipo de Proveedor', companyName: 'Empresa', contactName: 'Nombre de Contacto', contactPhone: 'Teléfono', whatsapp: 'WhatsApp', contactEmail: 'Correo', city: 'Ciudad de Operación', zone: 'Zona de Operación', timestamp: 'Fecha de Registro', edited: 'Editado', entryFileLink: 'Enlace Archivo Ingreso', contractLink: 'Enlace Contrato', negotiationProgress: 'Progreso de Negociación', fileAudit: 'Auditoría de Archivo', casNumber: 'N.º de Contrato (CAS)', progressTimestamp: 'Actualización de Progreso', comment: 'Comentario', plannedOperationDate: 'Fecha de Operación', handoverRM: 'RM de Traspaso', handoverNotified: 'Notificado', period: 'Período', vendorCode: 'Vendor Code', vendorId: 'Vendor ID', bankAccount: 'Cuenta Bancaria', regFeeAmount: 'Monto Sign up fee', regFeeStatus: 'Estado Sign up fee', regFeeDdl: 'DDL Sign up fee', regFeeDeferAgreed: 'Sign up fee Aplazada', depositAmount: 'Monto Depósito', depositStatus: 'Estado Depósito', depositDdl: 'DDL Depósito', depositDeferAgreed: 'Depósito Aplazado', procurementStatus: 'Compras', settlementRuleDate: 'Vigencia Regla Liquidación' }
};

app.get('/api/vendors/download', requireDownload('vendor'), async (req, res) => {
    try {
        const records = (await dbAll('SELECT * FROM leads ORDER BY id')).filter(isVendorRow);
        const lang = dlLang(req);
        const lab = VENDOR_LABELS[lang], procLabel = DL_PROC[lang], payLabel = DL_PAY[lang], act = DL_ACTIVE[lang];
        const activeLabel = (r) => {
            const v = (r.vendorActive || '').trim();
            if (v === 'frozen') return act.frozen;
            if (v === 'active') return act.active;
            if (v === 'inactive') return act.inactive;
            return r.negotiationProgress === 'Contract Signed' ? act.active : act.inactive;
        };
        const wb = new ExcelJS.Workbook();
        const s = wb.addWorksheet(DL_WS.vendor[lang]);
        s.columns = VENDOR_COLS.map(([key, width]) => ({ header: lab[key] || key, key, width }));
        s.getRow(1).font = { bold: true };
        s.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8F5E9' } };
        for (const r of records) {
            s.addRow({
                active: activeLabel(r), city: r.city || '', vendorCode: r.vendorCode || '', vendorId: r.vendorId || '', vmName: r.vmName || '',
                handoverRM: r.handoverRM || '', zone: r.zone || '', companyName: r.companyName || '',
                contactName: r.contactName || '', contactPhone: r.contactPhone || '', contactEmail: r.contactEmail || '', casNumber: r.casNumber || '',
                contractStatus: r.negotiationProgress || '', docLink: r.entryFileLink || r.contractLink || '',
                bankAccount: r.bankAccount || '', procurement: procLabel[r.procurementStatus] || '',
                signupStatus: payLabel[r.regFeeStatus] || '', depositStatus: payLabel[r.depositStatus] || ''
            });
        }
        s.views = [{ state: 'frozen', ySplit: 1 }];
        const tmp = `/tmp/Vendor_export_${Date.now()}.xlsx`;
        await wb.xlsx.writeFile(tmp);
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="Vendor_List_${new Date().toISOString().split('T')[0]}.xlsx"`);
        fs.createReadStream(tmp).pipe(res).on('finish', () => { try { fs.unlinkSync(tmp); } catch (e) {} });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.post('/api/import/excel', requireEdit('leads'), async (req, res) => {
    try {
        const { importExcel } = require('./import-excel');
        const filePath = req.body.filePath;
        if (!filePath || !fs.existsSync(filePath)) return res.status(400).json({ ok: false, error: '文件不存在' });
        const results = await importExcel(filePath);
        res.json({ ok: true, data: results });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.get('/api/download/excel', requireDownload('leads'), async (req, res) => {
    try {
        const records = await dbAll('SELECT * FROM leads ORDER BY id');
        const wb = new ExcelJS.Workbook();
        const lang = dlLang(req);
        const lab = LEADS_LABELS[lang], yn = DL_YESNO[lang];
        const s = wb.addWorksheet(DL_WS.leads[lang]);
        s.columns = LEADS_COLS.map(([key, width]) => ({ header: lab[key] || key, key, width }));
        s.getRow(1).font = {bold:true};
        s.getRow(1).fill = {type:'pattern',pattern:'solid',fgColor:{argb:'FFE8F5E9'}};
        for (const r of records) s.addRow({...r, edited:r.edited?yn[0]:yn[1], handoverNotified:r.handoverNotified?yn[0]:yn[1]});
        s.views = [{state:'frozen',ySplit:1}];
        const tmp = `/tmp/BD_export_${Date.now()}.xlsx`;
        await wb.xlsx.writeFile(tmp);
        res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition',`attachment; filename="BD_Registration_${new Date().toISOString().split('T')[0]}.xlsx"`);
        fs.createReadStream(tmp).pipe(res).on('finish',()=>{try{fs.unlinkSync(tmp)}catch(e){}});
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.get('/api/stats', async (req, res) => {
    try {
        const t = await dbGet('SELECT COUNT(*) as count FROM leads');
        const c = await dbAll("SELECT DISTINCT city FROM leads WHERE city IS NOT NULL AND city != ''");
        const cs = await dbGet("SELECT COUNT(*) as count FROM leads WHERE negotiationProgress = 'Contract Signed'");
        res.json({ ok: true, data: { total: t.count, cities: c.length, contractSigned: cs.count } });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// Team members API (for frontend dropdowns)
app.get('/api/team', (req, res) => {
    res.json({ ok: true, team: TEAM });
});

app.get('/api/health', (req, res) => {
    res.json({ ok: true, message: 'Server is running', database: 'SQLite', timestamp: new Date().toISOString() });
});

// 备份列表
app.get('/api/backups', (req, res) => {
    try {
        if (!fs.existsSync(BACKUP_DIR)) return res.json({ ok: true, data: [] });
        const files = fs.readdirSync(BACKUP_DIR).filter(f => f.endsWith('.db')).sort().reverse();
        const data = files.map(f => ({
            filename: f,
            size: fs.statSync(path.join(BACKUP_DIR, f)).size,
            date: f.replace('bd_registration_', '').replace('.db', '').replace(/_/g, ' ')
        }));
        res.json({ ok: true, data });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// 从备份恢复
app.post('/api/backups/restore', async (req, res) => {
    try {
        const { filename } = req.body;
        if (!filename || filename.includes('..')) return res.status(400).json({ ok: false, error: '无效文件名' });
        const backupFile = path.join(BACKUP_DIR, filename);
        if (!fs.existsSync(backupFile)) return res.status(404).json({ ok: false, error: '备份文件不存在' });
        // 先备份当前版本
        await backupDatabase();
        // 用备份覆盖当前数据库
        fs.copyFileSync(backupFile, DB_PATH);
        console.log(`🔄 已从备份恢复: ${filename}`);
        res.json({ ok: true, message: `已恢复到 ${filename}` });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// 手动触发备份（可选推云端）
app.post('/api/backups/create', async (req, res) => {
    try {
        const pushCloud = req.body?.pushToCloud !== false;
        await backupDatabase(pushCloud);
        res.json({ ok: true, message: pushCloud ? '备份完成（含云端归档）' : '本地备份完成' });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ==================== 启动 ====================
// ---- Admin Auth APIs ----
// Login: verify password, return session token
app.post('/api/admin/login', async (req, res) => {
    let { role, password } = req.body;
    if (!password) return res.json({ ok: false, error: 'Password required' });
    role = role || 'super'; // 兼容旧调用（不传 role 默认超级管理员）
    if (!ROLES[role]) return res.json({ ok: false, error: 'Unknown role' });
    try {
        const expected = ADMIN_PASSWORDS[role];
        if (!expected) return res.json({ ok: false, error: '该角色未配置密码 / Role password not configured (set env)' });
        if (hashPassword(password) !== expected) return res.json({ ok: false, error: 'Incorrect password' });
        const token = generateToken();
        sessions[token] = { created: Date.now(), expires: Date.now() + SESSION_DURATION, role };
        res.json({ ok: true, token, role });
    } catch (err) {
        res.json({ ok: false, error: err.message });
    }
});

// Check session validity（返回角色，供前端恢复权限）
app.post('/api/admin/check', (req, res) => {
    const token = req.headers['x-admin-token'] || req.body.token;
    const valid = isValidSession(token);
    res.json({ ok: true, valid, role: valid ? sessionRole(token) : '' });
});

// Logout: destroy session
app.post('/api/admin/logout', (req, res) => {
    const token = req.headers['x-admin-token'] || req.body.token;
    if (token && sessions[token]) delete sessions[token];
    res.json({ ok: true });
});

// Change password is disabled — password is fixed (obtain plaintext from owner)
app.post('/api/admin/change-password', (req, res) => {
    res.json({ ok: false, error: 'Password is fixed and cannot be changed' });
});

// Auth middleware: validates x-admin-token header for protected endpoints
function requireAuth(req, res, next) {
    const token = req.headers['x-admin-token'] || req.query.token;
    if (!token || !isValidSession(token)) {
        return res.status(401).json({ ok: false, error: 'Admin authentication required' });
    }
    next();
}

const server = app.listen(PORT, '0.0.0.0', async () => {
    console.log(`\n🚀 BD信息登记系统运行在 http://localhost:${PORT}`);
    console.log(`💾 数据库: SQLite (${DB_PATH})`);
    console.log(`📥 数据导出: Excel\n`);
    await initDatabase();
    await backupDatabase();
    await backfillFileAuditRejectedAt();
    try { await checkHandoverDeadlines(); } catch(e) { console.log('⚠️ 交接检查跳过:', e.message); }
    // 每6小时本地备份 + 每天推云端 + 每24小时检查交接
    setInterval(() => backupDatabase(false), 6*60*60*1000);
    setInterval(() => backupDatabase(true), 24*60*60*1000);
    setInterval(() => checkHandoverDeadlines(), 60*60*1000);
    // 公海资源：启动后同步一次 + 每小时增量同步 Google Sheet 的 Independent 线索（不可访问则安全跳过）
    syncPublicLeadsFromSheet().catch(() => {});
    setInterval(() => syncPublicLeadsFromSheet().catch(() => {}), 60*60*1000);
    // 每日运营数据：启动后拉取一次 + 每 24 小时用服务账号从 Drive 拉取 Tracker-slot ach（缺密钥则安全跳过）
    syncDailyOpsFromDrive().catch(() => {});
    setInterval(() => syncDailyOpsFromDrive().catch(() => {}), 24*60*60*1000);
    // 审批轮询：每 90s 读 Fernando 的 DChat 回复，统一处理换区 + 押金延期申请
    setInterval(() => checkFernandoApprovals().catch(() => {}), 90*1000);
});

process.on('SIGTERM', () => server.close(() => process.exit(0)));
process.on('SIGINT', () => server.close(() => process.exit(0)));
module.exports = app;
