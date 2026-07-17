const express = require('express');
const cors = require('cors');
const fs = require('fs-extra');
const path = require('path');
const { execSync } = require('child_process');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const session = require('express-session');
const db = require('./database');

const app = express();
app.use(express.json());
app.use(cors());

// Session Middleware
app.use(session({
  secret: 'super-secret-saas-manager-key-change-in-production',
  resave: false,
  saveUninitialized: false,
  cookie: { secure: false, maxAge: 24 * 60 * 60 * 1000 } // 1 day
}));

// Owner Auth Check Middleware for API
const requireAuth = (req, res, next) => {
  if (req.session && req.session.isOwner) {
    return next();
  }
  return res.status(401).json({ error: 'Unauthorized. Please login.' });
};

// Login API
app.post('/api/login', (req, res) => {
  const { username, password } = req.body;
  // Default owner credentials (can be moved to .env later)
  if (username === 'owner' && password === 'owner123') {
    req.session.isOwner = true;
    return res.json({ success: true, message: 'Logged in successfully' });
  }
  return res.status(401).json({ error: 'Invalid credentials' });
});

app.post('/api/logout', (req, res) => {
  req.session.destroy();
  res.json({ success: true });
});

// Protect static files manually
app.get('/', (req, res) => {
  if (req.session && req.session.isOwner) {
    return res.sendFile(path.join(__dirname, 'public', 'dashboard.html'));
  }
  return res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

// Expose public folder (assets and JS)
app.use(express.static('public'));

const BASE_TEMPLATE_DIR = '/root/billmnet';
const TENANTS_DIR = '/root/tenants';
const NGINX_CONF_DIR = '/root/saas-manager/nginx-configs';
const STARTING_PORT = 4000;

fs.ensureDirSync(TENANTS_DIR);
fs.ensureDirSync(NGINX_CONF_DIR);

function getNextPort() {
  const row = db.prepare("SELECT MAX(port) as max_port FROM tenants").get();
  return row.max_port ? row.max_port + 1 : STARTING_PORT;
}

app.post('/api/provision', requireAuth, (req, res) => {
  const { tenantName, domain, adminUsername, adminPassword, email, whatsapp, address, packageLevel, expiresAt } = req.body;
  
  if (!tenantName || !domain || !adminPassword) {
    return res.status(400).json({ error: 'Tenant name, domain, and admin password are required' });
  }

  // Check if exists
  const existing = db.prepare("SELECT * FROM tenants WHERE name = ? OR domain = ?").get(tenantName, domain);
  if (existing) {
    return res.status(400).json({ error: 'Tenant name or domain already exists' });
  }

  const port = getNextPort();
  const tenantDir = path.join(TENANTS_DIR, tenantName);

  try {
    // 1. Copy template
    fs.copySync(BASE_TEMPLATE_DIR, tenantDir, {
      filter: (src) => !src.includes('node_modules') && !src.includes('.git')
    });
    
    // We didn't copy node_modules to save time/space, wait, let's just symlink it or run npm install
    // For speed, let's just copy node_modules as well. It's faster than running npm install.
    // Let me revise this. If we copy node_modules it's 200MB. Symlinking is better.
    fs.symlinkSync(path.join(BASE_TEMPLATE_DIR, 'node_modules'), path.join(tenantDir, 'node_modules'), 'dir');

    // 2. Setup .env
    const envContent = `PORT=${port}
NODE_ENV=production
SESSION_SECRET=${crypto.randomBytes(32).toString('hex')}
MY_WEBHOOK_SECRET=${crypto.randomBytes(32).toString('hex')}
JWT_SECRET=${crypto.randomBytes(32).toString('hex')}
`;
    fs.writeFileSync(path.join(tenantDir, '.env'), envContent);

    // 3. Setup settings.json (Admin credentials)
    const settingsPath = path.join(tenantDir, 'settings.json');
    let settings = {};
    if (fs.existsSync(settingsPath)) {
      settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    }
    settings.server_port = parseInt(port, 10);
    settings.cookie_secure = false; // Required for HTTP testing
    settings.admin_username = adminUsername && adminUsername.trim() !== '' ? adminUsername : 'admin';
    settings.admin_password = adminPassword;
    settings.company_name = `${tenantName.toUpperCase()} ISP`;
    if (email) settings.company_email = email;
    if (whatsapp) {
      settings.company_phone = whatsapp;
      settings.whatsapp_admin_numbers = [whatsapp];
    }
    if (address) settings.company_address = address;

    // Apply Package Limits from DB
    const pkgName = packageLevel || 'Free';
    const pkgData = db.prepare("SELECT * FROM packages WHERE name = ?").get(pkgName);
    
    if (pkgData) {
      settings.package_limits = {
        name: pkgData.name,
        max_customers: pkgData.max_customers,
        max_routers: pkgData.max_routers,
        wa_gateway: Boolean(pkgData.wa_gateway),
        payment_gateway: Boolean(pkgData.payment_gateway),
        expires_at: expiresAt || null
      };
      settings.whatsapp_enabled = Boolean(pkgData.wa_gateway);
      settings.midtrans_enabled = Boolean(pkgData.payment_gateway);
      settings.tripay_enabled = Boolean(pkgData.payment_gateway);
    }

    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));

    // 3.5. Wipe the cloned database so it is fully empty for the new tenant
    try {
      const newDbPath = path.join(tenantDir, 'database', 'billing.db');
      if (fs.existsSync(newDbPath)) {
        const newDb = new Database(newDbPath);
        const tables = newDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name != 'app_settings'").all();
        for (let t of tables) {
          newDb.exec('DELETE FROM ' + t.name);
        }
        newDb.exec('VACUUM');
        newDb.close();
      }
    } catch (dbErr) {
      console.error("Failed to wipe database for new tenant:", dbErr);
    }

    // 4. Save to DB
    const info = db.prepare("INSERT INTO tenants (name, domain, port, admin_username, email, whatsapp, address, package, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      tenantName, domain, port, 
      adminUsername || 'admin', email || '', whatsapp || '', address || '', pkgName, expiresAt || null
    );

    // Sync package sidebar settings to the new tenant
    const tenant = db.prepare("SELECT * FROM tenants WHERE name = ?").get(tenantName);
    const pkg = db.prepare("SELECT * FROM packages WHERE name = ?").get(pkgName);
    if (pkg && pkg.sidebar_settings) {
      const states = JSON.parse(pkg.sidebar_settings || '{}');
      syncTenantSidebar(tenant, states);
    }

    // 5. Start with PM2
    const pm2Name = `tenant-${tenantName}`;
    execSync(`npx pm2 start app-customer.js --name "${pm2Name}"`, { cwd: tenantDir });
    execSync(`npx pm2 save`, { cwd: tenantDir });

    // 6. Generate Nginx Config
    const nginxConf = `server {
    listen 80;
    server_name ${domain};

    location / {
        proxy_pass http://127.0.0.1:${port};
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_cache_bypass $http_upgrade;
    }
}`;
    const confPath = path.join(NGINX_CONF_DIR, `${tenantName}.conf`);
    fs.writeFileSync(confPath, nginxConf);

    res.json({
      success: true,
      message: 'Tenant provisioned successfully',
      tenant: { id: info.lastInsertRowid, name: tenantName, domain, port },
      nginxConfigGeneratedAt: confPath,
      instruction: `Please link the nginx config: sudo ln -s ${confPath} /etc/nginx/sites-enabled/ && sudo systemctl reload nginx`
    });
  } catch (error) {
    console.error("Provisioning error:", error);
    res.status(500).json({ error: 'Failed to provision tenant', details: error.message });
  }
});

app.post('/api/tenants/:id/toggle', requireAuth, (req, res) => {
  const { id } = req.params;
  const tenant = db.prepare("SELECT * FROM tenants WHERE id = ?").get(id);
  if (!tenant) return res.status(404).json({ error: 'Tenant not found' });

  const newStatus = tenant.status === 'active' ? 'suspended' : 'active';
  
  try {
    if (newStatus === 'suspended') {
      execSync(`npx pm2 stop tenant-${tenant.name}`, { stdio: 'ignore' });
    } else {
      execSync(`npx pm2 start tenant-${tenant.name}`, { stdio: 'ignore' });
    }
    
    db.prepare("UPDATE tenants SET status = ? WHERE id = ?").run(newStatus, id);
    res.json({ success: true, status: newStatus });
  } catch (error) {
    console.error("Toggle error:", error);
    res.status(500).json({ error: 'Failed to toggle status', details: error.message });
  }
});

app.delete('/api/tenants/:id', requireAuth, (req, res) => {
  const { id } = req.params;
  const tenant = db.prepare("SELECT * FROM tenants WHERE id = ?").get(id);
  if (!tenant) return res.status(404).json({ error: 'Tenant not found' });

  try {
    // 1. Stop and delete PM2 process
    try {
      execSync(`npx pm2 stop tenant-${tenant.name}`, { stdio: 'ignore' });
      execSync(`npx pm2 delete tenant-${tenant.name}`, { stdio: 'ignore' });
      execSync(`npx pm2 save`, { stdio: 'ignore' });
    } catch(pm2Err) {
      console.warn("PM2 delete warning:", pm2Err.message);
    }

    // 2. Remove Tenant Directory
    const tenantDir = path.join(TENANTS_DIR, tenant.name);
    if (fs.existsSync(tenantDir)) {
      fs.removeSync(tenantDir);
    }

    // 3. Remove Nginx Config
    const confPath = path.join(NGINX_CONF_DIR, `${tenant.name}.conf`);
    if (fs.existsSync(confPath)) {
      fs.removeSync(confPath);
    }

    // 4. Delete from Database
    db.prepare("DELETE FROM tenants WHERE id = ?").run(id);

    res.json({ success: true, message: 'Tenant completely deleted' });
  } catch (error) {
    console.error("Delete error:", error);
    res.status(500).json({ error: 'Failed to delete tenant', details: error.message });
  }
});

app.get('/api/tenants/:id/sidebar', requireAuth, (req, res) => {
  const { id } = req.params;
  const tenant = db.prepare("SELECT * FROM tenants WHERE id = ?").get(id);
  if (!tenant) return res.status(404).json({ error: 'Tenant not found' });
  
  try {
    const dbPath = path.join(TENANTS_DIR, tenant.name, 'database', 'billing.db');
    if (fs.existsSync(dbPath)) {
      const tenantDb = new Database(dbPath);
      const row = tenantDb.prepare("SELECT value FROM app_settings WHERE key = 'sidebar_menu_states'").get();
      tenantDb.close();
      if (row) {
        return res.json({ states: JSON.parse(row.value) });
      }
    }
    
    // Fallback to settings.json
    const settingsPath = path.join(TENANTS_DIR, tenant.name, 'settings.json');
    if (fs.existsSync(settingsPath)) {
      const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      return res.json({ states: settings.sidebar_menu_states || {} });
    }
    return res.json({ states: {} });
  } catch (error) {
    console.error("GET sidebar error:", error);
    res.status(500).json({ error: 'Failed to read sidebar settings' });
  }
});

app.put('/api/tenants/:id/sidebar', requireAuth, (req, res) => {
  const { id } = req.params;
  const { states } = req.body;
  const tenant = db.prepare("SELECT * FROM tenants WHERE id = ?").get(id);
  if (!tenant) return res.status(404).json({ error: 'Tenant not found' });

  try {
    syncTenantSidebar(tenant, states);
    return res.json({ success: true });
  } catch (error) {
    console.error("PUT sidebar error:", error);
    res.status(500).json({ error: 'Failed to save sidebar settings' });
  }
});

function syncTenantSidebar(tenant, states) {
  // Save to SQLite database (app_settings)
  const dbPath = path.join(TENANTS_DIR, tenant.name, 'database', 'billing.db');
  if (fs.existsSync(dbPath)) {
    const tenantDb = new Database(dbPath);
    // Ensure app_settings exists just in case
    tenantDb.exec(`
      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);
    tenantDb.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('sidebar_menu_states', ?)").run(JSON.stringify(states || {}));
    tenantDb.close();
  }
}

app.put('/api/tenants/:id', requireAuth, (req, res) => {
  const { id } = req.params;
  const { domain, port, adminUsername, adminPassword, email, whatsapp, address, packageLevel, expiresAt } = req.body;
  
  if (!domain || !port) {
    return res.status(400).json({ error: 'Domain and port are required' });
  }

  const tenant = db.prepare("SELECT * FROM tenants WHERE id = ?").get(id);
  if (!tenant) return res.status(404).json({ error: 'Tenant not found' });

  // Check unique constraints
  const existingDomain = db.prepare("SELECT id FROM tenants WHERE domain = ? AND id != ?").get(domain, id);
  if (existingDomain) return res.status(400).json({ error: 'Domain already in use' });

  const existingPort = db.prepare("SELECT id FROM tenants WHERE port = ? AND id != ?").get(port, id);
  if (existingPort) return res.status(400).json({ error: 'Port already in use' });

  try {
    // 1. Stop PM2
    execSync(`npx pm2 stop tenant-${tenant.name}`, { stdio: 'ignore' });

    // 2. Update settings.json
    const tenantDir = path.join(TENANTS_DIR, tenant.name);
    const settingsPath = path.join(tenantDir, 'settings.json');
    if (fs.existsSync(settingsPath)) {
      let settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      settings.server_port = parseInt(port, 10);
      if (adminUsername && adminUsername.trim() !== '') settings.admin_username = adminUsername;
      if (adminPassword && adminPassword.trim() !== '') settings.admin_password = adminPassword;
      if (email !== undefined) settings.company_email = email;
      if (whatsapp !== undefined) {
        settings.company_phone = whatsapp;
        settings.whatsapp_admin_numbers = [whatsapp];
      }
      if (address !== undefined) settings.company_address = address;
      
      if (packageLevel) {
        const pkgData = db.prepare("SELECT * FROM packages WHERE name = ?").get(packageLevel);
        if (pkgData) {
          settings.package_limits = {
            name: pkgData.name,
            max_customers: pkgData.max_customers,
            max_routers: pkgData.max_routers,
            wa_gateway: Boolean(pkgData.wa_gateway),
            payment_gateway: Boolean(pkgData.payment_gateway),
            expires_at: expiresAt || null
          };
          settings.whatsapp_enabled = Boolean(pkgData.wa_gateway);
          settings.midtrans_enabled = Boolean(pkgData.payment_gateway);
          settings.tripay_enabled = Boolean(pkgData.payment_gateway);
        }
      }
      
      fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
    }

    // 3. Regenerate Nginx Conf
    const nginxTemplate = `
server {
    listen 80;
    server_name ${domain};
    
    location / {
        proxy_pass http://localhost:${port};
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_cache_bypass $http_upgrade;
    }
}
`;
    const confPath = path.join(__dirname, 'nginx-configs', `${tenant.name}.conf`);
    fs.writeFileSync(confPath, nginxTemplate);

    // 4. Update Database
    const pkgName = packageLevel || tenant.package;
    db.prepare(`
      UPDATE tenants 
      SET domain = ?, port = ?, admin_username = ?, email = ?, whatsapp = ?, address = ?, package = ?, expires_at = ?
      WHERE id = ?
    `).run(
      domain, port, 
      adminUsername || 'admin', email || '', whatsapp || '', address || '', pkgName, expiresAt || null,
      id
    );

    // Sync package sidebar settings to the tenant if the package was updated
    if (packageLevel) {
      const pkg = db.prepare("SELECT * FROM packages WHERE name = ?").get(packageLevel);
      if (pkg && pkg.sidebar_settings) {
        const tenantUpdated = db.prepare("SELECT * FROM tenants WHERE id = ?").get(id);
        const states = JSON.parse(pkg.sidebar_settings || '{}');
        syncTenantSidebar(tenantUpdated, states);
      }
    }

    // 5. Start PM2
    if (tenant.status === 'active') {
      execSync(`npx pm2 start tenant-${tenant.name}`, { stdio: 'ignore' });
    }

    res.json({ success: true, message: 'Tenant updated successfully', instruction: 'Please reload nginx: sudo systemctl reload nginx' });
  } catch (error) {
    console.error("Update error:", error);
    res.status(500).json({ error: 'Failed to update tenant', details: error.message });
  }
});

app.get('/api/tenants', requireAuth, (req, res) => {
  const tenants = db.prepare("SELECT * FROM tenants").all();
  res.json(tenants);
});

// --- PACKAGE CRUD ---
app.get('/api/packages', requireAuth, (req, res) => {
  const pkgs = db.prepare("SELECT * FROM packages ORDER BY max_customers ASC").all();
  res.json(pkgs);
});

app.post('/api/packages', requireAuth, (req, res) => {
  const { name, max_customers, max_routers, wa_gateway, payment_gateway } = req.body;
  if (!name) return res.status(400).json({ error: 'Package name is required' });
  try {
    db.prepare("INSERT INTO packages (name, max_customers, max_routers, wa_gateway, payment_gateway) VALUES (?, ?, ?, ?, ?)").run(
      name, max_customers || 0, max_routers || 0, wa_gateway ? 1 : 0, payment_gateway ? 1 : 0
    );
    res.json({ success: true, message: 'Package created' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to create package', details: err.message });
  }
});

app.put('/api/packages/:id', requireAuth, (req, res) => {
  const { id } = req.params;
  const { name, max_customers, max_routers, wa_gateway, payment_gateway } = req.body;
  try {
    db.prepare("UPDATE packages SET name = ?, max_customers = ?, max_routers = ?, wa_gateway = ?, payment_gateway = ? WHERE id = ?")
      .run(name, max_customers, max_routers, wa_gateway ? 1 : 0, payment_gateway ? 1 : 0, id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update package' });
  }
});

// GET package sidebar settings
app.get('/api/packages/:id/sidebar', requireAuth, (req, res) => {
  const { id } = req.params;
  const pkg = db.prepare("SELECT * FROM packages WHERE id = ?").get(id);
  if (!pkg) return res.status(404).json({ error: 'Package not found' });

  try {
    const states = JSON.parse(pkg.sidebar_settings || '{}');
    return res.json({ states });
  } catch (err) {
    return res.json({ states: {} });
  }
});

// PUT package sidebar settings
app.put('/api/packages/:id/sidebar', requireAuth, (req, res) => {
  const { id } = req.params;
  const { states } = req.body;
  
  const pkg = db.prepare("SELECT * FROM packages WHERE id = ?").get(id);
  if (!pkg) return res.status(404).json({ error: 'Package not found' });

  try {
    const statesJson = JSON.stringify(states || {});
    db.prepare("UPDATE packages SET sidebar_settings = ? WHERE id = ?").run(statesJson, id);

    // Sync to all tenants with this package
    const tenants = db.prepare("SELECT * FROM tenants WHERE package = ?").all(pkg.name);
    for (const tenant of tenants) {
      syncTenantSidebar(tenant, states);
    }
    
    res.json({ success: true });
  } catch (err) {
    console.error("Failed to update package sidebar:", err);
    res.status(500).json({ error: 'Failed to update package sidebar' });
  }
});

app.delete('/api/packages/:id', requireAuth, (req, res) => {
  const { id } = req.params;
  try {
    // Check if in use
    const pkgData = db.prepare("SELECT name FROM packages WHERE id = ?").get(id);
    if (!pkgData) return res.status(404).json({ error: 'Not found' });
    const inUse = db.prepare("SELECT COUNT(*) as c FROM tenants WHERE package = ?").get(pkgData.name).c;
    if (inUse > 0) return res.status(400).json({ error: `Cannot delete: Package is currently used by ${inUse} tenants.` });

    db.prepare("DELETE FROM packages WHERE id = ?").run(id);
    res.json({ success: true, message: 'Package deleted' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete package', details: err.message });
  }
});

const PORT = 9000;
app.listen(PORT, () => {
  console.log(`SaaS Manager running on port ${PORT}`);
});
