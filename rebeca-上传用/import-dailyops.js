// 每日运营数据导入：从 Target_daily_tracker xlsx 读
//   - Tracker-slot ach 表：每日 Assessed slots(assessed) / Achieved slots(achieved) / Achievement rate(ach)
//     结构：row1=日期(每个日期跨 3 列)，row2=[City,RM/VM,Vendor,Daily active?, (Assessed,Achieved,rate)×N]
//     取法：对每个 row2=='Achievement rate' 的列 c → 日期=row1[c]，achieved=col(c-1)，assessed=col(c-2)，ach=col(c)
//   - 上线骑手数(online)：Vendor Achievement 表按 vendor+date 汇总 online_rider_cnt
// 覆盖式写 leads.dailyOps（JSON [{d,online,assessed,achieved,ach}]，日期升序）。按 vendorCode 精确匹配。
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const ExcelJS = require('exceljs');

const DB_PATH = path.join(__dirname, 'data', 'bd_registration.db');
function dbRun(sql, params = []) {
    return new Promise((resolve, reject) => {
        const db = new sqlite3.Database(DB_PATH, sqlite3.OPEN_READWRITE, (err) => {
            if (err) { reject(err); return; }
            db.run('PRAGMA busy_timeout=5000', () => {
                db.run(sql, params, function (e) { db.close(); e ? reject(e) : resolve({ changes: this.changes }); });
            });
        });
    });
}
function dbAll(sql, params = []) {
    return new Promise((resolve, reject) => {
        const db = new sqlite3.Database(DB_PATH, sqlite3.OPEN_READONLY, (err) => {
            if (err) { reject(err); return; }
            db.all(sql, params, (e, rows) => { db.close(); e ? reject(e) : resolve(rows || []); });
        });
    });
}
// Vendor Code 归一化：去重音符（RÁPIDITOS→RAPIDITOS、ENVÍAGUIA→ENVIAGUIA）+ 去空格 + 大写，
// 使表格里带重音的编码能匹配到库里无重音的同一 Vendor
const codeKey = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s/g, '').toUpperCase();

// 关键：日期单元格可能是「公式对象·result 为 Date」，需一并 toISOString，否则 String(Date) 走本地时区会错日期
const norm = v => {
    if (v && typeof v === 'object') {
        if (v instanceof Date) return v.toISOString().slice(0, 10);
        if (v.result instanceof Date) return v.result.toISOString().slice(0, 10);
        if (v.result !== undefined) return v.result;
        if (v.text !== undefined) return v.text;
        return null;
    }
    return v;
};
const isCode = s => /DIDI/i.test(String(s || ''));
const dstr = v => { const n = norm(v); return (n instanceof Date) ? n.toISOString().slice(0, 10) : String(n || '').slice(0, 10); };

async function importDailyOps(filePath) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(filePath);

    const sa = wb.getWorksheet('Tracker-slot ach');
    const va = wb.getWorksheet('Vendor Achievement');
    if (!sa || !va) throw new Error('缺少工作表：需要「Tracker-slot ach」和「Vendor Achievement」');

    // A. 每日 Assessed / Achieved / Achievement rate（每个 rate 列 c：assessed=c-2, achieved=c-1, rate=c）
    const rateCols = [];
    for (let c = 1; c <= sa.columnCount; c++) {
        if (String(norm(sa.getRow(2).getCell(c).value) || '').trim() === 'Achievement rate') {
            const d = dstr(sa.getRow(1).getCell(c).value);
            if (/^\d{4}-\d{2}-\d{2}$/.test(d)) rateCols.push({ col: c, date: d });
        }
    }
    if (!rateCols.length) throw new Error('Tracker-slot ach 未找到「Achievement rate」列');
    const allDates = [...new Set(rateCols.map(r => r.date))].sort();
    const numOr = (v) => { const n = norm(v); return (n !== null && n !== '' && !isNaN(Number(n))) ? Number(n) : null; };
    const slotMap = {};  // code -> date -> {assessed, achieved, ach}
    for (let i = 3; i <= sa.rowCount; i++) {
        const code = String(norm(sa.getRow(i).getCell(3).value) || '').trim();
        if (!isCode(code)) continue;
        const row = sa.getRow(i);
        const m = slotMap[code] = slotMap[code] || {};
        for (const { col, date } of rateCols) {
            const ach = numOr(row.getCell(col).value);
            const achieved = numOr(row.getCell(col - 1).value);
            const assessed = numOr(row.getCell(col - 2).value);
            if (ach == null && achieved == null && assessed == null) continue;
            m[date] = {
                assessed: assessed,
                achieved: achieved,
                ach: ach == null ? null : Math.round(ach * 1000) / 1000
            };
        }
    }

    // B. 上线骑手数（汇总 online_rider_cnt）
    const hdr = {}; for (let c = 1; c <= 40; c++) { const h = String(norm(va.getRow(1).getCell(c).value) || '').trim(); if (h) hdr[h] = c; }
    if (!hdr['Vendor Code'] || !hdr['Date'] || !hdr['online_rider_cnt']) throw new Error('Vendor Achievement 缺少 Vendor Code / Date / online_rider_cnt 列');
    const onlineMap = {};
    for (let i = 2; i <= va.rowCount; i++) {
        const code = String(norm(va.getRow(i).getCell(hdr['Vendor Code']).value) || '').trim(); if (!code) continue;
        const date = dstr(va.getRow(i).getCell(hdr['Date']).value); if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
        const online = Number(norm(va.getRow(i).getCell(hdr['online_rider_cnt']).value)) || 0;
        const m = onlineMap[code] = onlineMap[code] || {};
        m[date] = (m[date] || 0) + online;
    }

    // C. 合并 + 覆盖式写库
    // 预取库内全部 vendorCode，建「归一化键 → 实际库编码」映射，使表格里带重音的编码能命中无重音的同一 Vendor
    const dbCodes = await dbAll("SELECT vendorCode FROM leads WHERE vendorCode IS NOT NULL AND vendorCode<>''");
    const dbCodeByKey = {};
    for (const row of dbCodes) { const k = codeKey(row.vendorCode); if (k && !(k in dbCodeByKey)) dbCodeByKey[k] = row.vendorCode; }
    const codes = [...new Set([...Object.keys(slotMap), ...Object.keys(onlineMap)])];
    let matched = 0; const unmatched = [];
    for (const code of codes) {
        const arr = allDates.map(d => {
            const s = (slotMap[code] && slotMap[code][d]) || null;
            return {
                d,
                online: (onlineMap[code] && onlineMap[code][d] != null) ? onlineMap[code][d] : 0,
                assessed: s ? s.assessed : null,
                achieved: s ? s.achieved : null,
                ach: s ? s.ach : null
            };
        }).filter(x => x.ach != null || x.assessed != null || x.achieved != null || x.online > 0);
        if (!arr.length) continue;
        // 优先按归一化键命中库内实际编码（含重音差异）；命中不到再回退原编码精确匹配
        const dbCode = dbCodeByKey[codeKey(code)] || code;
        const r = await dbRun('UPDATE leads SET dailyOps=? WHERE vendorCode=?', [JSON.stringify(arr), dbCode]);
        if (r.changes > 0) matched++; else unmatched.push(code);
    }
    return { total: codes.length, matched, unmatched: unmatched.length, unmatchedCodes: unmatched.slice(0, 20), dateFrom: allDates[0], dateTo: allDates[allDates.length - 1], days: allDates.length };
}

module.exports = { importDailyOps };
