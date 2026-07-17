const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const dbPath = path.join(__dirname, 'saas.db');
const db = new Database(dbPath);

// Initialize schema
db.exec(`
  CREATE TABLE IF NOT EXISTS tenants (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE NOT NULL,
    domain TEXT UNIQUE NOT NULL,
    port INTEGER UNIQUE NOT NULL,
    status TEXT DEFAULT 'active',
    admin_username TEXT DEFAULT 'admin',
    email TEXT DEFAULT '',
    whatsapp TEXT DEFAULT '',
    address TEXT DEFAULT '',
    package TEXT DEFAULT 'Free',
    expires_at DATETIME,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS packages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE NOT NULL,
    max_customers INTEGER NOT NULL,
    max_routers INTEGER NOT NULL,
    wa_gateway BOOLEAN DEFAULT 0,
    payment_gateway BOOLEAN DEFAULT 0,
    sidebar_settings TEXT DEFAULT '{}',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

// Seed initial packages if empty
const pkgCount = db.prepare("SELECT COUNT(*) as count FROM packages").get().count;
if (pkgCount === 0) {
  const insertPkg = db.prepare("INSERT INTO packages (name, max_customers, max_routers, wa_gateway, payment_gateway) VALUES (?, ?, ?, ?, ?)");
  insertPkg.run('Free', 50, 1, 0, 0);
  insertPkg.run('Basic', 200, 2, 1, 0);
  insertPkg.run('Pro', 1000, 5, 1, 1);
  insertPkg.run('Enterprise', 999999999, 999999999, 1, 1);
}

// Simple migration for existing DB
const addColumn = (colName, typeAndDefault) => {
  try {
    const tableInfo = db.pragma('table_info(tenants)');
    if (!tableInfo.some(col => col.name === colName)) {
      db.exec(`ALTER TABLE tenants ADD COLUMN ${colName} ${typeAndDefault}`);
    }
  } catch (e) {
    console.error(`Error migrating column ${colName}:`, e);
  }
};

addColumn('admin_username', "TEXT DEFAULT 'admin'");
addColumn('email', "TEXT DEFAULT ''");
addColumn('whatsapp', "TEXT DEFAULT ''");
addColumn('address', "TEXT DEFAULT ''");
addColumn('package', "TEXT DEFAULT 'Free'");

// Migration for packages
const addPackageColumn = (colName, typeAndDefault) => {
  try {
    const tableInfo = db.pragma('table_info(packages)');
    if (!tableInfo.some(col => col.name === colName)) {
      db.exec(`ALTER TABLE packages ADD COLUMN ${colName} ${typeAndDefault}`);
    }
  } catch (e) {
    console.error(`Error migrating column ${colName} in packages:`, e);
  }
};
addPackageColumn('sidebar_settings', "TEXT DEFAULT '{}'");

module.exports = db;
