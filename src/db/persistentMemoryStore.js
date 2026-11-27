const fs = require('fs');
const path = require('path');

const STATE_FILE_PATH = path.join(__dirname, 'persisted_state.json');
const TMP_FILE_PATH = path.join('/tmp', 'persisted_vms_state.json');

function getActiveFilePath() {
  try {
    const dir = path.dirname(STATE_FILE_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(STATE_FILE_PATH + '.test', '1');
    fs.unlinkSync(STATE_FILE_PATH + '.test');
    return STATE_FILE_PATH;
  } catch (e) {
    return TMP_FILE_PATH;
  }
}

let saveTimeout = null;

async function savePersistedState(pool) {
  try {
    const filePath = getActiveFilePath();
    const data = {};

    const tables = ['visitors', 'registrations', 'registration_vehicles', 'invite_tokens', 'audit_logs', 'system_settings'];
    for (const table of tables) {
      try {
        const res = await pool.query(`SELECT * FROM ${table}`);
        data[table] = res.rows;
      } catch (err) {
        data[table] = [];
      }
    }

    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
    // Also mirror to /tmp if feasible
    try {
      if (filePath !== TMP_FILE_PATH) {
        fs.writeFileSync(TMP_FILE_PATH, JSON.stringify(data, null, 2), 'utf8');
      }
    } catch (e) {}

    console.log(`[Persistent Store] Persisted ${data.registrations?.length || 0} registrations & ${data.visitors?.length || 0} visitors to disk.`);
  } catch (err) {
    console.error('[Persistent Store Error] Failed to persist memory state:', err.message);
  }
}

function triggerDebouncedSave(pool) {
  if (saveTimeout) clearTimeout(saveTimeout);
  saveTimeout = setTimeout(() => {
    savePersistedState(pool);
  }, 1500);
}

async function restorePersistedState(pool) {
  try {
    let filePath = STATE_FILE_PATH;
    if (!fs.existsSync(filePath) && fs.existsSync(TMP_FILE_PATH)) {
      filePath = TMP_FILE_PATH;
    }

    if (!fs.existsSync(filePath)) {
      console.log('[Persistent Store] No prior persisted state snapshot found on disk.');
      return false;
    }

    const raw = fs.readFileSync(filePath, 'utf8');
    const data = JSON.parse(raw);
    console.log(`[Persistent Store] Restoring state from ${filePath}...`);

    // 1. Restore Visitors
    if (Array.isArray(data.visitors) && data.visitors.length > 0) {
      for (const v of data.visitors) {
        const existing = await pool.query('SELECT id FROM visitors WHERE id = $1', [v.id]);
        if (existing.rows.length === 0) {
          const cols = Object.keys(v);
          const vals = Object.values(v);
          const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
          await pool.query(
            `INSERT INTO visitors (${cols.join(', ')}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`,
            vals
          );
        }
      }
    }

    // 2. Restore Registrations
    if (Array.isArray(data.registrations) && data.registrations.length > 0) {
      for (const r of data.registrations) {
        const existing = await pool.query('SELECT id FROM registrations WHERE id = $1', [r.id]);
        if (existing.rows.length === 0) {
          const cols = Object.keys(r);
          const vals = Object.values(r);
          const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
          await pool.query(
            `INSERT INTO registrations (${cols.join(', ')}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`,
            vals
          );
        } else {
          // Update status & timestamps if changed
          await pool.query(
            `UPDATE registrations SET status = $1, presence_status = $2, lifecycle_status = $3 WHERE id = $4`,
            [r.status, r.presence_status, r.lifecycle_status, r.id]
          );
        }
      }
    }

    // 3. Restore Registration Vehicles
    if (Array.isArray(data.registration_vehicles) && data.registration_vehicles.length > 0) {
      for (const rv of data.registration_vehicles) {
        const existing = await pool.query('SELECT id FROM registration_vehicles WHERE id = $1', [rv.id]);
        if (existing.rows.length === 0) {
          const cols = Object.keys(rv);
          const vals = Object.values(rv);
          const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
          await pool.query(
            `INSERT INTO registration_vehicles (${cols.join(', ')}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`,
            vals
          );
        }
      }
    }

    // 4. Restore Invite Tokens
    if (Array.isArray(data.invite_tokens) && data.invite_tokens.length > 0) {
      for (const it of data.invite_tokens) {
        const existing = await pool.query('SELECT id FROM invite_tokens WHERE id = $1', [it.id]);
        if (existing.rows.length === 0) {
          const cols = Object.keys(it);
          const vals = Object.values(it);
          const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
          await pool.query(
            `INSERT INTO invite_tokens (${cols.join(', ')}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`,
            vals
          );
        }
      }
    }

    console.log(`[Persistent Store] Restored ${data.registrations?.length || 0} registrations & ${data.visitors?.length || 0} visitors successfully.`);
    return true;
  } catch (err) {
    console.error('[Persistent Store Error] Error restoring persisted state:', err.message);
    return false;
  }
}

module.exports = {
  savePersistedState,
  restorePersistedState,
  triggerDebouncedSave,
};
