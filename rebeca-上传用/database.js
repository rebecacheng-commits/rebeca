const sqlite3 = require('sqlite3').verbose();
const path = require('path');

// 数据库文件路径
const DB_PATH = path.join(__dirname, 'data', 'bd_registration.db');

// 创建数据库连接
const db = new sqlite3.Database(DB_PATH, (err) => {
    if (err) {
        console.error('数据库连接失败:', err);
    } else {
        console.log('✅ 数据库连接成功:', DB_PATH);
        initDatabase();
    }
});

// 初始化数据库表
function initDatabase() {
    const createTableSQL = `
        CREATE TABLE IF NOT EXISTS leads (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            vmName TEXT NOT NULL,
            supplierType TEXT,
            companyName TEXT NOT NULL,
            contactName TEXT,
            contactPhone TEXT,
            whatsapp TEXT,
            contactEmail TEXT,
            city TEXT,
            zone TEXT,
            entryFileLink TEXT,
            contractLink TEXT,
            negotiationProgress TEXT DEFAULT '',
            settlementProgress TEXT DEFAULT '',
            progressTimestamp TEXT,
            plannedOperationDate TEXT,
            handoverRM TEXT,
            handoverNotified INTEGER DEFAULT 0,
            edited INTEGER DEFAULT 0,
            timestamp TEXT NOT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
        
        CREATE INDEX IF NOT EXISTS idx_companyName ON leads(companyName);
        CREATE INDEX IF NOT EXISTS idx_contactEmail ON leads(contactEmail);
        CREATE INDEX IF NOT EXISTS idx_negotiationProgress ON leads(negotiationProgress);
    `;
    
    db.run(createTableSQL, (err) => {
        if (err) {
            console.error('创建表失败:', err);
        } else {
            console.log('✅ 数据库表初始化成功');
        }
    });
}

// 封装数据库操作为Promise
function run(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function(err) {
            if (err) reject(err);
            else resolve({ id: this.lastID, changes: this.changes });
        });
    });
}

function get(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => {
            if (err) reject(err);
            else resolve(row);
        });
    });
}

function all(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => {
            if (err) reject(err);
            else resolve(rows);
        });
    });
}

module.exports = {
    db,
    run,
    get,
    all,
    initDatabase
};
