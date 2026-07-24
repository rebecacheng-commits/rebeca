#!/usr/bin/env node
/**
 * 姓名规范化工具：把 leads.vmName / handoverRM 里的简写/异体写法
 * 统一为 VM+RM 名册中的唯一规范全名（与 server.js TEAM 一致）。
 *
 * 用法：
 *   node normalize-names.js            只读：列出将要执行的映射（默认演练，不改数据）
 *   node normalize-names.js --apply    执行：先整库备份到 data/backups/，再批量改名
 *
 * 规则：某值的归一化 token 全部 ⊆ 某规范全名 token 即视为同一人；
 *   - 命中唯一规范名且与当前值不同 → 改名
 *   - 已是规范名 / 命中 0 个（名册外的人）/ 命中多个（歧义）→ 不动，单独报告
 */
const path = require('path');
const fs = require('fs');
const sqlite3 = require('sqlite3').verbose();

// 与 server.js TEAM 一致的 VM+RM 名册（规范全名）
const ROSTER = [
  'Francisco Franco Martinez', 'Esteban Alcocer Ávila', 'Julio César Villafranco Pérez',
  'Chris Ruiz Salazar', 'Roberto Reyes Camacho', 'Jesús García Zapata',
  'Cristian Castro Rubio', 'Ricardo Cano Mendiola', 'Alan González Rodríguez',
  'Ramsés González López', 'Tania Cruz Ruiz', 'Miguel Arriola Reséndiz'
];
// 人工指定映射（名册自动匹配不到、但已知同一人）：精确（去空格）匹配后改名
const MANUAL_MAP = { vmName: { 'Erik Esteban': 'Esteban Alcocer Ávila' } };
const normName = (s) => (s == null ? '' : String(s)).toLowerCase().normalize('NFD')
  .replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
const ROSTER_TOK = ROSTER.map(n => ({ name: n, toks: normName(n).split(' ').filter(Boolean) }));

// 返回 {status:'rename'|'canonical'|'none'|'ambiguous', target?}
function resolve(value) {
  const toks = normName(value).split(' ').filter(Boolean);
  if (!toks.length) return { status: 'none' };
  const hits = ROSTER_TOK.filter(r => toks.every(t => r.toks.includes(t)));
  if (hits.length === 0) return { status: 'none' };
  if (hits.length > 1) return { status: 'ambiguous', targets: hits.map(h => h.name) };
  const target = hits[0].name;
  return value === target ? { status: 'canonical' } : { status: 'rename', target };
}

const APPLY = process.argv.includes('--apply');
const DB = path.join(__dirname, 'data', 'bd_registration.db');
const db = new sqlite3.Database(DB);
const all = (q, p = []) => new Promise((res, rej) => db.all(q, p, (e, r) => e ? rej(e) : res(r)));
const run = (q, p = []) => new Promise((res, rej) => db.run(q, p, function (e) { e ? rej(e) : res(this.changes); }));

(async () => {
  console.log('数据库:', DB, APPLY ? '  【模式：执行改名】' : '  【模式：只读演练】');
  const plan = [];        // {field, from, to, count}
  const skip = { none: [], ambiguous: [] };
  for (const field of ['vmName', 'handoverRM']) {
    const rows = await all(`SELECT TRIM(${field}) AS v, COUNT(*) AS c FROM leads WHERE TRIM(${field})!='' GROUP BY TRIM(${field})`);
    const manual = MANUAL_MAP[field] || {};
    for (const { v, c } of rows) {
      if (manual[v] && manual[v] !== v) { plan.push({ field, from: v, to: manual[v], count: c }); continue; }
      const r = resolve(v);
      if (r.status === 'rename') plan.push({ field, from: v, to: r.target, count: c });
      else if (r.status === 'none') skip.none.push(`${field}: "${v}"×${c}`);
      else if (r.status === 'ambiguous') skip.ambiguous.push(`${field}: "${v}"×${c} → [${r.targets.join(' | ')}]`);
    }
  }
  console.log('\n===== 将改名（' + plan.length + ' 组）=====');
  for (const p of plan) console.log(`  [${p.field}]  "${p.from}"  →  "${p.to}"   (${p.count} 条)`);
  if (skip.none.length) { console.log('\n----- 名册外·保持不动（' + skip.none.length + '）-----'); skip.none.forEach(x => console.log('  ' + x)); }
  if (skip.ambiguous.length) { console.log('\n----- 歧义·需人工确认（' + skip.ambiguous.length + '）-----'); skip.ambiguous.forEach(x => console.log('  ' + x)); }

  if (!plan.length) { console.log('\n✅ 无需改名。'); db.close(); return; }
  if (!APPLY) {
    console.log('\n（演练，未改动）确认后执行：node normalize-names.js --apply（会先整库备份）');
    db.close(); return;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const bdir = path.join(__dirname, 'data', 'backups'); fs.mkdirSync(bdir, { recursive: true });
  const bak = path.join(bdir, 'prenamenorm_' + stamp + '.db'); fs.copyFileSync(DB, bak);
  console.log('\n🗂️ 已备份整库 →', bak);
  let total = 0;
  for (const p of plan) {
    const n = await run(`UPDATE leads SET ${p.field}=?, updated_at=CURRENT_TIMESTAMP WHERE TRIM(${p.field})=?`, [p.to, p.from]);
    total += n;
    console.log(`  ✅ [${p.field}] "${p.from}" → "${p.to}"  改 ${n} 条`);
  }
  console.log(`\n✅ 完成，共更新 ${total} 条。回滚：用备份覆盖 ${path.basename(DB)} 后重启 PM2。`);
  db.close();
})().catch(e => { console.error('出错:', e.message); db.close(); process.exit(1); });
