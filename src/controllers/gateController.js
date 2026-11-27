const db = require('../config/db');
const { broadcastSyncEvent } = require('../sockets/syncServer');
const { logSystemAction } = require('../services/auditLogger');
const { checkSystematicCheckouts } = require('./expiryService');

// Indian Standard Time (IST, UTC+5:30) parsing and validation helpers
function parseISTDateTime(input) {
  if (!input) return null;
  if (input instanceof Date) return input;
  const str = String(input).trim();
  if (str.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(str)) {
    return new Date(str);
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(str)) {
    const fullStr = str.length === 16 ? `${str}:00+05:30` : `${str}+05:30`;
    return new Date(fullStr);
  }
  return new Date(str);
}

function getISTParts(date) {
  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  const istDate = new Date(date.getTime() + istOffsetMs);
  return {
    year: istDate.getUTCFullYear(),
    month: istDate.getUTCMonth() + 1,
    day: istDate.getUTCDate(),
    hours: istDate.getUTCHours(),
    minutes: istDate.getUTCMinutes(),
    dateStr: `${istDate.getUTCFullYear()}-${String(istDate.getUTCMonth() + 1).padStart(2, '0')}-${String(istDate.getUTCDate()).padStart(2, '0')}`,
  };
}


// Issue #54: Centralized ± 8 hours SAT active window validation
// Operating hours: 5:00 AM <= SAT <= SDT <= 10:00 PM
function calculateActiveWindow(validFromInput, validUntilInput) {
  const sat = validFromInput ? parseISTDateTime(validFromInput) : new Date();
  const sdt = validUntilInput ? parseISTDateTime(validUntilInput) : new Date(sat.getTime() + 12 * 3600 * 1000);

  const satParts = getISTParts(sat);
  const sdtParts = getISTParts(sdt);
  const satDay5AM = new Date(`${satParts.dateStr}T05:00:00+05:30`);
  const sdtDay10PM = new Date(`${sdtParts.dateStr}T22:00:00+05:30`);

  const satMinus8 = new Date(sat.getTime() - 8 * 60 * 60 * 1000);
  const satPlus8 = new Date(sat.getTime() + 8 * 60 * 60 * 1000);

  // If (SAT-8) > 5am of SAT date, active from (SAT-8); else active from 5am of SAT date
  const activeStart = satMinus8 > satDay5AM ? satMinus8 : satDay5AM;

  // If (SAT+8) < SDT, active till (SAT+8); else active till SDT (clamped to 10pm of SDT date)
  let activeEnd = satPlus8 < sdt ? satPlus8 : sdt;
  if (activeEnd > sdtDay10PM) {
    activeEnd = sdtDay10PM;
  }

  return {
    sat,
    sdt,
    activeStart,
    activeEnd,
    satDay5AM,
    sdtDay10PM,
  };
}

function computeVisitorStatuses(reg, customNow) {
  const now = customNow || new Date();
  const { sat, sdt, activeStart, activeEnd } = calculateActiveWindow(reg.valid_from, reg.valid_until);
  const validFrom = sat;
  const validUntil = sdt;
  const isPerm = isPermanentPass(reg);

  // Approval check: Pass must be approved, permanent, VVIP, or bypassed
  const isApproved = isPerm || !!reg.is_vvip || !!reg.bypassed_by_admin || reg.status === 'APPROVED' || reg.status === 'INSIDE_CAMPUS' || reg.status === 'CHECKED_OUT';
  const isPending = String(reg.status || '').startsWith('PENDING');
  const isRejected = reg.status === 'REJECTED';

  // Issue #54: Boundary validation (active between activeStart and activeEnd)
  const isTooEarly = !isPerm && now < activeStart;
  const departureTimePassed = !isPerm && (now > sdt || now > activeEnd);
  const isWithinArrivalWindow = isPerm || (now >= activeStart && now <= activeEnd);
  const windowStart = activeStart;
  const windowEnd = activeEnd;

  let arrivalStatus = 'ACTIVE_WINDOW';
  if (!isApproved) {
    arrivalStatus = isRejected ? 'REJECTED' : 'NOT_APPROVED';
  } else if (isTooEarly) {
    arrivalStatus = 'TOO_EARLY';
  } else if (departureTimePassed) {
    arrivalStatus = 'EXPIRED';
  } else {
    arrivalStatus = 'ACTIVE_WINDOW';
  }

  // Track if visitor has entered campus at least once
  const hasEnteredOnce = !!(reg.first_entry_at || reg.status === 'INSIDE_CAMPUS' || reg.status === 'CHECKED_OUT' || reg.lifecycle_status === 'CHECKED-IN' || reg.lifecycle_status === 'CHECKED-OUT');
  const isCurrentlyInsideDB = reg.status === 'INSIDE_CAMPUS' || reg.presence_status === 'currently_inside';

  // Category 1: Lifecycle Status (Yet to Arrive, CHECKED-IN, CHECKED-OUT, Not Yet Approved)
  // Category 2: Physical Presence Status (currently_inside, currently_outside, over_stayed)
  let lifecycleStatus = 'Yet to Arrive';
  let presenceStatus = 'currently_outside';

  if (!hasEnteredOnce) {
    // Before first gate entry
    if (!isApproved) {
      lifecycleStatus = isRejected ? 'REJECTED' : 'Not Yet Approved';
    } else {
      lifecycleStatus = 'Yet to Arrive';
    }
    presenceStatus = 'currently_outside';
  } else {
    // Has entered campus at least once
    if (isCurrentlyInsideDB) {
      if (departureTimePassed) {
        // Point 12: Staying inside past SDT -> CHECKED-IN and over_stayed
        lifecycleStatus = 'CHECKED-IN';
        presenceStatus = 'over_stayed';
      } else {
        // Point 8 & 10: Inside campus within SDT -> CHECKED-IN and currently_inside
        lifecycleStatus = 'CHECKED-IN';
        presenceStatus = 'currently_inside';
      }
    } else {
      // Currently outside campus (either exited temporarily or checked-out)
      if (departureTimePassed || reg.status === 'CHECKED_OUT' || reg.lifecycle_status === 'CHECKED-OUT') {
        // Point 11: Left and did not return by SDT -> CHECKED-OUT and currently_outside
        lifecycleStatus = 'CHECKED-OUT';
        presenceStatus = 'currently_outside';
      } else {
        // Point 9: Gone out within SDT -> CHECKED-IN and currently_outside
        lifecycleStatus = 'CHECKED-IN';
        presenceStatus = 'currently_outside';
      }
    }
  }

  // Button Enablement Validations (Point 4, 8, 9, 10, 11, 12):
  // IN button:
  // - MUST be approved
  // - Enabled if within arrival window AND before SDT (!departureTimePassed)
  // - AND presence is currently_outside (either Yet to Arrive or re-entry within SDT)
  // - AND not already CHECKED-OUT
  const isInEnabled = isApproved && isWithinArrivalWindow && !departureTimePassed && presenceStatus === 'currently_outside' && lifecycleStatus !== 'CHECKED-OUT';

  // OUT button:
  // - Enabled if Visitor's status is 'currently_inside' (within SDT) or 'over_stayed' (past SDT)
  // - Disabled once CHECKED-OUT or when currently_outside
  const isOutEnabled = presenceStatus === 'currently_inside' || presenceStatus === 'over_stayed';

  let approvalLabel = isApproved ? 'Approved' : isRejected ? 'Rejected' : 'Not Yet Approved';
  if (reg.status === 'PENDING_L1') approvalLabel = 'Not Yet Approved (Awaiting Host Approval)';
  if (reg.status === 'PENDING_L2') approvalLabel = 'Not Yet Approved (Awaiting L2 Approval)';
  if (reg.status === 'PENDING_SUPERVISOR') approvalLabel = 'Not Yet Approved (Awaiting Guard Supervisor Approval)';
  if (reg.status === 'PENDING_ACCOMMODATION') approvalLabel = 'Not Yet Approved (Awaiting Accommodation Approval)';

  return {
    is_approved: isApproved,
    approval_status: isApproved ? 'APPROVED' : (isRejected ? 'REJECTED' : 'NOT_APPROVED'),
    approval_label: approvalLabel,
    lifecycle_status: lifecycleStatus,
    presence_status: presenceStatus,
    departure_time_passed: departureTimePassed,
    is_expired: departureTimePassed,
    is_valid: isApproved && !departureTimePassed,
    is_within_arrival_window: isWithinArrivalWindow,
    earliest_allowed_entry: windowStart.toISOString(),
    arrival_status: arrivalStatus,
    is_in_enabled: isInEnabled,
    is_out_enabled: isOutEnabled,
  };
}

function isPermanentPass(reg) {
  if (!reg) return false;
  if (reg.is_permanent_pass === true) return true;
  const pCode = String(reg.pass_code || '').toUpperCase();
  if (pCode.startsWith('MAID-PERM') || pCode.startsWith('DEVOTEE-PERM') || pCode.startsWith('FAM-PERM') || pCode.startsWith('HOST-') || pCode.startsWith('PERM-')) {
    return true;
  }
  const category = String(reg.visitor_category || '').toUpperCase();
  if (['MAID', 'CARETAKER', 'DEVOTEE', 'FREQUENT_VISITOR', 'FAMILY_MEMBER'].includes(category)) {
    return true;
  }
  return false;
}

// 1. Lookup Registration by Passcode, QR Code Hash, Phone Number, or Vehicle No
async function verifyGatePass(req, res) {
  const query = req.params.query || req.params.passCode || req.query.query; // passcode, qr content, phone number, or vehicle_no
  if (!query) {
    return res.status(400).json({ success: false, message: 'Search parameter required.' });
  }

  let cleanQuery = String(query).trim().replace(/^["']|["']$/g, '');

  // Parse scanned QR content if JSON payload e.g. {"passCode":"PASS-1001", ...}
  if (cleanQuery.includes('passCode') || cleanQuery.includes('pass_code')) {
    const jsonMatch = cleanQuery.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[0]);
        if (parsed.passCode || parsed.pass_code) {
          cleanQuery = String(parsed.passCode || parsed.pass_code).trim();
        }
      } catch (e) {
        // Ignore JSON parse error and proceed
      }
    }
  }

  // Parse scanned QR content if URL link e.g. http://localhost:3000/?pass=PASS-1001 or /pass/PASS-1001
  if (cleanQuery.includes('pass=')) {
    const match = cleanQuery.match(/pass=([A-Za-z0-9_-]+)/);
    if (match) cleanQuery = match[1];
  } else if (cleanQuery.includes('code=')) {
    const match = cleanQuery.match(/code=([A-Za-z0-9_-]+)/);
    if (match) cleanQuery = match[1];
  } else if (cleanQuery.includes('passCode=')) {
    const match = cleanQuery.match(/passCode=([A-Za-z0-9_-]+)/);
    if (match) cleanQuery = match[1];
  } else if (cleanQuery.includes('/pass/')) {
    const match = cleanQuery.match(/\/pass\/([A-Za-z0-9_-]+)/);
    if (match) cleanQuery = match[1];
  } else if (cleanQuery.includes('/pass-details/')) {
    const match = cleanQuery.match(/\/pass-details\/([A-Za-z0-9_-]+)/);
    if (match) cleanQuery = match[1];
  }

  // Issue #79: Strip any query params or trailing slashes
  cleanQuery = cleanQuery.split('?')[0].split('#')[0].replace(/\/+$/, '').trim();
  const passWithPrefix = /^\d{6}$/.test(cleanQuery) ? `PASS-${cleanQuery}` : cleanQuery;

  try {
    // Allows searching by Passcode, Phone Number, Vehicle No, Visitor Name, or Registration ID
    const result = await db.query(
      `SELECT * FROM (
        SELECT DISTINCT ON (COALESCE(r.pass_code, CAST(r.id AS VARCHAR)))
          r.*, 
          v.full_name as visitor_name, v.phone as visitor_phone, v.email as visitor_email, v.gender as visitor_gender,
          v.photo_url, v.id_type, v.id_number, v.id_card_number, v.id_card_image_url, v.visitor_category, v.company_name, v.is_frequent_visitor, v.has_smartphone,
          u.name as host_name, u.phone as host_phone, u.flat_info as host_flat_info, u.role as host_role,
          rfm.relationship as family_relationship,
          rv.plate_number as registered_plate_number,
          rv.vehicle_type as registered_vehicle_type
        FROM registrations r 
        JOIN visitors v ON r.visitor_id = v.id 
        LEFT JOIN users u ON r.host_id = u.id 
        LEFT JOIN resident_family_members rfm ON r.family_member_id = rfm.id
        LEFT JOIN registration_vehicles rv ON rv.registration_id = r.id
        WHERE LOWER(r.pass_code) = LOWER($1) 
           OR LOWER(r.pass_code) = LOWER('PASS-' || $1)
           OR LOWER(r.pass_code) = LOWER($2)
           OR r.pass_code ILIKE '%' || $1 || '%'
           OR LOWER(COALESCE(r.guid, '')) = LOWER($1) 
           OR LOWER(COALESCE(v.vehicle_no, '')) ILIKE '%' || $1 || '%' 
           OR LOWER(COALESCE(r.vehicle_no, '')) ILIKE '%' || $1 || '%' 
           OR LOWER(COALESCE(rv.plate_number, '')) ILIKE '%' || $1 || '%'
           OR v.phone ILIKE '%' || $1
           OR v.full_name ILIKE '%' || $1 || '%'
           OR CAST(r.id AS TEXT) = $1
        ORDER BY COALESCE(r.pass_code, CAST(r.id AS VARCHAR)), r.id DESC
      ) sub
      ORDER BY 
        CASE 
          WHEN LOWER(sub.pass_code) = LOWER($1) OR LOWER(sub.pass_code) = LOWER('PASS-' || $1) OR LOWER(sub.pass_code) = LOWER($2) THEN 1
          WHEN CAST(sub.id AS TEXT) = $1 THEN 2
          WHEN sub.visitor_phone = $1 THEN 3
          WHEN LOWER(sub.visitor_name) = LOWER($1) THEN 4
          WHEN sub.visitor_name ILIKE $1 || '%' THEN 5
          ELSE 6
        END,
        sub.id DESC
      LIMIT 25`,
      [cleanQuery, passWithPrefix]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'No matching gate pass found for query: ' + cleanQuery });
    }

    const allGates = ['NORTH_GATE', 'SOUTH_GATE', 'EAST_GATE', 'WEST_GATE', 'STAFF_GATE'];
    const currentGate = (req.query.gateName || 'NORTH_GATE').toUpperCase();
    const graceHours = await getGraceHoursWindow();
    const now = new Date();

    const matches = result.rows.map((reg) => {
      let auditApproverName = null;
      let auditApproverRole = null;
      reg.approved_by_display = reg.approved_by_name 
        ? `${reg.approved_by_name} (${reg.approved_by_role || 'Approver'})` 
        : reg.bypassed_by_admin 
        ? 'Super Admin (Direct Auto-Approve)' 
        : reg.host_name 
        ? `${reg.host_name} (Host Pre-Approval)` 
        : 'System Approved';

      const { sat, sdt, activeStart, activeEnd } = calculateActiveWindow(reg.valid_from, reg.valid_until);
      const isPerm = isPermanentPass(reg);
      const isApproved = isPerm || !!reg.is_vvip || !!reg.bypassed_by_admin || reg.status === 'APPROVED' || reg.status === 'INSIDE_CAMPUS' || reg.status === 'CHECKED_OUT';
      
      const isTooEarly = !isPerm && now < activeStart;
      const isExpired = !isPerm && (now > sdt || now > activeEnd);
      const isActive = isPerm || (isApproved && !isTooEarly && !isExpired);
      const windowStart = activeStart;
      const windowEnd = activeEnd;

      let arrivalStatus = 'VALID_FOR_ENTRY';
      let arrivalMessage = isPerm
        ? 'Permanent Multi-Entry Passcard - Valid 24/7 for unlimited entry & exit'
        : `Pass valid for entry (Active between ${activeStart.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} and ${activeEnd.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})`;

      if (!isApproved) {
        arrivalStatus = reg.status === 'REJECTED' ? 'REJECTED' : 'NOT_APPROVED';
        arrivalMessage = `⛔ Inactive QR Code: Visitor pass is not approved (${reg.status === 'REJECTED' ? 'REJECTED by Host' : reg.status}).`;
      } else if (isTooEarly) {
        arrivalStatus = 'TOO_EARLY';
        arrivalMessage = `⛔ Inactive QR Code: Scan attempt is too early. Pass will become active on ${activeStart.toLocaleDateString()} at ${activeStart.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`;
      } else if (isExpired) {
        arrivalStatus = 'EXPIRED';
        arrivalMessage = `⛔ Inactive QR Code: Pass validity has expired. Pass was valid until ${activeEnd.toLocaleDateString()} at ${activeEnd.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`;
      }

      let egressStatus = 'NORMAL_EXIT';
      if (!isPerm && reg.status === 'INSIDE_CAMPUS' && now > windowEnd) {
        egressStatus = 'OVERSTAY';
      }

      const computedStatuses = computeVisitorStatuses(reg);
      const maskedHostPhone = reg.host_phone ? reg.host_phone.replace(/(\+\d{2}\s?\d{2})\d{4}(\d{4})/, '$1****$2') : '';

      // Point 1 & 2: Mask visitor phone and hide Aadhaar for guards & gate terminals
      const isGuard = !req.user || req.user.role !== 'ADMIN';
      const rawVisPhone = String(reg.visitor_phone || '').trim();
      const last4 = rawVisPhone.replace(/\D/g, '').slice(-4) || '****';
      const maskedVisPhone = `******${last4}`;

      return {
        ...reg,
        ...computedStatuses,
        is_active: isActive,
        is_valid_for_entry: isActive,
        arrival_status: arrivalStatus,
        arrival_message: arrivalMessage,
        visitor_phone: isGuard ? maskedVisPhone : reg.visitor_phone,
        visitor_phone_masked: maskedVisPhone,
        id_number: isGuard ? null : reg.id_number,
        id_card_number: isGuard ? null : reg.id_card_number,
        id_card_image_url: isGuard ? null : reg.id_card_image_url,
        host_phone_masked: maskedHostPhone,
        vehicle_details: reg.vehicle_no || reg.registered_plate_number || reg.visitor_vehicle_no || 'None',
        allowed_gates: allGates,
        restricted_gates: [],
        is_current_gate_allowed: true,
        current_gate_checked: currentGate,
        grace_hours: graceHours,
        earliest_allowed_entry: windowStart.toISOString(),
        latest_allowed_entry: windowEnd.toISOString(),
        overstay_threshold: windowEnd.toISOString(),
        arrival_status: arrivalStatus,
        arrival_message: arrivalMessage,
        egress_status: egressStatus,
      };
    });

    const primaryPass = matches[0];

    // Fetch multiple vehicles & logs for primary pass (Point 3: up to 5 vehicles)
    try {
      const vehRes = await db.query(`SELECT * FROM registration_vehicles WHERE registration_id = $1 LIMIT 5`, [primaryPass.id]);
      primaryPass.vehicles = vehRes.rows;
      const logsRes = await db.query(
        `SELECT gl.*, u.name as guard_name, u.role as guard_role
         FROM gate_logs gl
         LEFT JOIN users u ON gl.recorded_by_guard_id = u.id
         WHERE gl.registration_id = $1
         ORDER BY gl.id DESC`,
        [primaryPass.id]
      );
      primaryPass.gate_movement_logs = logsRes.rows;
    } catch (vErr) {}

    res.json({
      success: true,
      pass: primaryPass,
      matches,
      count: matches.length,
    });
  } catch (err) {
    console.error('Error verifying gate pass:', err);
    res.status(500).json({ success: false, message: 'Gate pass lookup failed.' });
  }
}

// Helper to get time window grace hours setting (default 8 hours)
async function getGraceHoursWindow() {
  try {
    const res = await db.query("SELECT value FROM system_settings WHERE key = 'PASS_TIME_WINDOW_GRACE_HOURS'");
    return res.rows.length > 0 ? parseFloat(res.rows[0].value) || 8 : 8;
  } catch (err) {
    return 8;
  }
}

// 2. Gate Check-in (IN) or Check-out (OUT)
async function processGateMovement(req, res) {
  const { registration_id, gate_name, direction, adult_men_count, adult_women_count, children_count, vehicle_no, remarks } = req.body;

  if (!registration_id || !gate_name || !direction) {
    return res.status(400).json({ success: false, message: 'Registration ID, gate name, and direction required.' });
  }

  if (!['NORTH_GATE', 'EAST_GATE', 'WEST_GATE', 'SOUTH_GATE'].includes(gate_name)) {
    return res.status(400).json({ success: false, message: 'Invalid gate name.' });
  }

  if (gate_name === 'SOUTH_GATE' && req.user.role !== 'SECURITY_HEAD' && req.user.role !== 'ADMIN') {
    return res.status(403).json({ success: false, message: 'South Gate access requires Security Head authorization.' });
  }

  try {
    // Enforce Super Admin Configured Gate Direction Mode (BOTH, IN_ONLY, OUT_ONLY, CLOSED)
    const dirRes = await db.query(
      `SELECT direction_mode FROM gate_direction_config WHERE gate_name = $1 AND is_active = true`,
      [gate_name]
    );
    const dirMode = dirRes.rows.length > 0 ? dirRes.rows[0].direction_mode : 'BOTH';

    if (dirMode === 'CLOSED') {
      return res.status(403).json({ success: false, message: `Gate '${gate_name}' is currently CLOSED by Super Admin.` });
    }
    if (dirMode === 'IN_ONLY' && direction === 'OUT') {
      return res.status(403).json({ success: false, message: `Gate '${gate_name}' is configured for INGRESS ONLY (Entry). Outbound movement is disabled.` });
    }
    if (dirMode === 'OUT_ONLY' && direction === 'IN') {
      return res.status(403).json({ success: false, message: `Gate '${gate_name}' is configured for EGRESS ONLY (Exit). Inbound movement is disabled.` });
    }

    await db.query('BEGIN');

    const regRes = await db.query(
      `SELECT r.*, v.full_name as visitor_name 
       FROM registrations r 
       JOIN visitors v ON r.visitor_id = v.id 
       WHERE r.id = $1`,
      [registration_id]
    );

    if (regRes.rows.length === 0) {
      await db.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Registration record not found.' });
    }

    const reg = regRes.rows[0];

    const { sat, sdt, activeStart, activeEnd } = calculateActiveWindow(reg.valid_from, reg.valid_until);
    const isPerm = isPermanentPass(reg);
    const now = new Date();
    const windowStart = activeStart;
    const windowEnd = activeEnd;

    if (direction === 'IN') {
      if (!isPerm && reg.status !== 'APPROVED' && reg.status !== 'CHECKED_OUT' && reg.status !== 'INSIDE_CAMPUS' && !reg.is_vvip && !reg.bypassed_by_admin) {
        await db.query('ROLLBACK');
        return res.status(400).json({ success: false, message: `Cannot process IN entry. Pass status is ${reg.status}` });
      }

      // Issue #54: Enforce active window limits (5am <= SAT <= SDT <= 10pm)
      if (!isPerm && (now > sdt || now > activeEnd)) {
        await db.query('ROLLBACK');
        return res.status(400).json({
          success: false,
          message: `Scheduled departure / active window (${activeEnd.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}) has passed. IN entry is disabled.`,
        });
      }

      if (!isPerm && now < activeStart) {
        await db.query('ROLLBACK');
        return res.status(400).json({
          success: false,
          message: `Entry window not yet open. Pass will become active on ${activeStart.toLocaleDateString()} at ${activeStart.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`,
        });
      }
    }

    if (direction === 'OUT') {
      // Rule 8: OUT button should be enabled if Visitor's status is 'currently_inside'
      const isInside = reg.status === 'INSIDE_CAMPUS' || reg.presence_status === 'currently_inside' || reg.presence_status === 'over_stayed';
      if (!isInside && !isPerm && reg.status === 'CHECKED_OUT') {
        await db.query('ROLLBACK');
        return res.status(400).json({
          success: false,
          message: 'Visitor is already marked as CHECKED-OUT.',
        });
      }
    }

    const menCount = adult_men_count !== undefined ? parseInt(adult_men_count) : reg.adult_men_count;
    const womenCount = adult_women_count !== undefined ? parseInt(adult_women_count) : reg.adult_women_count;
    const boysCount = req.body.boys_count !== undefined ? parseInt(req.body.boys_count) : (reg.boys_count || 0);
    const girlsCount = req.body.girls_count !== undefined ? parseInt(req.body.girls_count) : (reg.girls_count || 0);
    const kidsCount = children_count !== undefined ? parseInt(children_count) : (boysCount + girlsCount);
    const totalCount = menCount + womenCount + boysCount + girlsCount;

    const maxIdRes = await db.query('SELECT COALESCE(MAX(id), 0) + 1 as next_id FROM gate_logs');
    const nextLogId = parseInt(maxIdRes.rows[0].next_id, 10);
    const gateLogGuid = `GLOG-${Math.random().toString(36).substring(2, 10).toUpperCase()}`;

    // Insert Gate Log
    const logRes = await db.query(
      `INSERT INTO gate_logs (id, guid, registration_id, visitor_id, gate_name, direction, person_count, adult_men_count, adult_women_count, children_count, boys_count, girls_count, vehicle_no, recorded_by_guard_id, remarks)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING *`,
      [nextLogId, gateLogGuid, registration_id, reg.visitor_id, gate_name, direction, totalCount, menCount, womenCount, kidsCount, boysCount, girlsCount, vehicle_no || '', req.user?.id || 1, remarks || '']
    );

    // Rule 5, 9, 10:
    // IN: lifecycle_status = 'CHECKED-IN', presence_status = 'currently_inside', status = 'INSIDE_CAMPUS'
    // OUT: guest going out is just 'currently_outside', lifecycle remains 'CHECKED-IN' (unless departure time already passed -> 'CHECKED-OUT')
    let newStatus = reg.status;
    let newLifecycle = reg.lifecycle_status || 'CHECKED-IN';
    let newPresence = 'currently_inside';
    let firstEntryAt = reg.first_entry_at;
    let lastEntryAt = reg.last_entry_at;
    let lastExitAt = reg.last_exit_at;

    if (direction === 'IN') {
      newStatus = 'INSIDE_CAMPUS';
      newLifecycle = 'CHECKED-IN';
      newPresence = 'currently_inside';
      if (!firstEntryAt) firstEntryAt = now;
      lastEntryAt = now;
    } else if (direction === 'OUT') {
      newPresence = 'currently_outside';
      lastExitAt = now;
      if (isPerm) {
        newStatus = 'APPROVED';
        newLifecycle = 'CHECKED-IN';
      } else {
        // Rule 10: If guest is going OUT and estimated departure time is passed, systematically check them OUT
        if (now > validUntil) {
          newStatus = 'CHECKED_OUT';
          newLifecycle = 'CHECKED-OUT';
        } else {
          // Temporary Exit (Rule 9): Still CHECKED-IN lifecycle, but currently_outside.
          // Set status = 'APPROVED' to allow re-entry before valid_until.
          newStatus = 'APPROVED';
          newLifecycle = 'CHECKED-IN';
        }
      }
    }

    await db.query(
      `UPDATE registrations 
       SET status = $1, 
           lifecycle_status = $2, 
           presence_status = $3, 
           first_entry_at = COALESCE(first_entry_at, $4),
           last_entry_at = COALESCE($5, last_entry_at),
           last_exit_at = COALESCE($6, last_exit_at),
           adult_men_count = $7, 
           adult_women_count = $8, 
           children_count = $9, 
           boys_count = $10, 
           girls_count = $11, 
           person_count = $12,
           vehicle_no = COALESCE($13, vehicle_no)
       WHERE id = $14`,
      [newStatus, newLifecycle, newPresence, firstEntryAt, lastEntryAt, lastExitAt, menCount, womenCount, kidsCount, boysCount, girlsCount, totalCount, vehicle_no || null, registration_id]
    );

    if (vehicle_no) {
      await db.query(`UPDATE visitors SET vehicle_no = $1 WHERE id = $2`, [vehicle_no, reg.visitor_id]);
    }

    if (Array.isArray(req.body.vehicles)) {
      await db.query('DELETE FROM registration_vehicles WHERE registration_id = $1', [registration_id]);
      const validVehs = req.body.vehicles.slice(0, 5).filter(v => v.plate_number && String(v.plate_number).trim() !== '');
      for (const veh of validVehs) {
        const maxRv = await db.query('SELECT COALESCE(MAX(id), 0) + 1 as next_id FROM registration_vehicles');
        const nextRvId = parseInt(maxRv.rows[0].next_id, 10);
        const vType = (veh.vehicle_type && veh.vehicle_type !== 'Select') ? veh.vehicle_type : 'Two-Wheeler';
        await db.query(
          `INSERT INTO registration_vehicles (id, registration_id, plate_number, vehicle_type, driver_name, driver_phone)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [nextRvId, registration_id, veh.plate_number.trim(), vType, veh.driver_name || '', veh.driver_phone || '']
        );
      }
      if (validVehs.length > 0) {
        const firstPlate = validVehs[0].plate_number.trim();
        await db.query('UPDATE registrations SET vehicle_no = $1 WHERE id = $2', [firstPlate, registration_id]);
        await db.query('UPDATE visitors SET vehicle_no = $1 WHERE id = $2', [firstPlate, reg.visitor_id]);
      }
    }

    await logSystemAction(req, {
      action: `GATE_${direction}`,
      entity_type: 'REGISTRATION',
      entity_id: registration_id,
      status: 'SUCCESS',
      remarks: `Gate ${direction} recorded at ${gate_name} for ${reg.visitor_name} (Pass: ${reg.pass_code}). Lifecycle: ${newLifecycle}, Presence: ${newPresence}. Breakdown - Men: ${menCount}, Women: ${womenCount}, Children: ${kidsCount}`
    });

    await db.query('COMMIT');

    broadcastSyncEvent('GATE_MOVEMENT', {
      gate_name,
      direction,
      registration_id,
      visitor_name: reg.visitor_name,
      pass_code: reg.pass_code,
      host_id: reg.host_id,
      total_count: totalCount,
      adult_men_count: menCount,
      adult_women_count: womenCount,
      children_count: kidsCount,
      status: newStatus,
      lifecycle_status: newLifecycle,
      presence_status: newPresence,
      timestamp: new Date(),
    });

    const computed = computeVisitorStatuses({
      ...reg,
      status: newStatus,
      lifecycle_status: newLifecycle,
      presence_status: newPresence,
      first_entry_at: firstEntryAt,
      last_entry_at: lastEntryAt,
      last_exit_at: lastExitAt
    }, now);

    res.json({
      success: true,
      message: direction === 'IN' 
        ? `Visitor successfully checked IN at ${gate_name}. Status: Inside Campus` 
        : `Visitor stepped OUT at ${gate_name}. Status: ${newLifecycle} (${newPresence})`,
      status: newStatus,
      lifecycle_status: newLifecycle,
      presence_status: newPresence,
      is_in_enabled: computed.is_in_enabled,
      is_out_enabled: computed.is_out_enabled,
      gate_log: logRes.rows[0],
    });
  } catch (err) {
    await db.query('ROLLBACK');
    console.error('Error processing gate movement:', err);
    res.status(500).json({ success: false, message: 'Server error processing gate movement.' });
  }
}

// 3. Get Active Visitors Currently Inside Campus
async function getVisitorsInsideCampus(req, res) {
  try {
    const result = await db.query(
      `SELECT r.*, 
              v.full_name as visitor_name, v.phone as visitor_phone, v.email as visitor_email, v.gender as visitor_gender,
              v.photo_url, v.id_card_image_url, v.id_type, v.id_number, v.id_card_number, v.visitor_category, 
              u.name as host_name, u.phone as host_phone, u.flat_info as host_flat_info, d.name as department
       FROM registrations r 
       JOIN visitors v ON r.visitor_id = v.id 
       LEFT JOIN users u ON r.host_id = u.id 
       LEFT JOIN departments d ON u.department_id = d.id
       WHERE (r.status = 'INSIDE_CAMPUS' OR r.presence_status = 'currently_inside') 
       ORDER BY r.created_at DESC`
    );
    res.json({ success: true, count: result.rows.length, visitors: result.rows });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to fetch campus visitors.' });
  }
}

// 4. Get Gate Spot Registrations Queue (Submitted at Gate)
async function getSpotRegistrationsQueue(req, res) {
  try {
    const result = await db.query(
      `SELECT r.*, 
              v.full_name as visitor_name, v.phone as visitor_phone, v.email as visitor_email, v.gender as visitor_gender,
              v.photo_url, v.id_type, v.id_number, v.id_card_number, v.id_card_image_url, v.visitor_category,
              u.name as host_name, u.phone as host_phone, d.name as department
       FROM registrations r 
       JOIN visitors v ON r.visitor_id = v.id 
       LEFT JOIN users u ON r.host_id = u.id 
       LEFT JOIN departments d ON u.department_id = d.id
       WHERE r.registration_type IN ('SPOT_REGISTRATION', 'SPOT_UNFAMILIAR', 'WALKIN') 
         AND r.status IN ('PENDING_SUPERVISOR', 'PENDING_SPOT_APPROVAL', 'PENDING_L1', 'PENDING_L2', 'REJECTED', 'APPROVED', 'INSIDE_CAMPUS')
       ORDER BY r.created_at DESC LIMIT 50`
    );
    res.json({ success: true, count: result.rows.length, spot_requests: result.rows });
  } catch (err) {
    console.error('Error fetching spot registrations queue:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch spot registrations queue.' });
  }
}

// 5. Guard Assigns Resident / Employee / PRO to Spot Registration
async function assignHostToSpotRegistration(req, res) {
  const { registration_id, host_id, remarks } = req.body;
  if (!registration_id || !host_id) {
    return res.status(400).json({ success: false, message: 'Registration ID and Host ID are required.' });
  }

  try {
    await db.query('BEGIN');
    
    const hostRes = await db.query('SELECT name, flat_info, role FROM users WHERE id = $1', [host_id]);
    if (hostRes.rows.length === 0) {
      await db.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Assigned Host/PRO not found.' });
    }
    const host = hostRes.rows[0];

    const regRes = await db.query(
      `UPDATE registrations 
       SET host_id = $1, status = 'PENDING_L1' 
       WHERE id = $2 
       RETURNING *`,
      [host_id, registration_id]
    );

    if (regRes.rows.length === 0) {
      await db.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Spot registration not found.' });
    }

    const reg = regRes.rows[0];

    // Fetch visitor details
    const vRes = await db.query('SELECT full_name FROM visitors WHERE id = $1', [reg.visitor_id]);
    const visitorName = vRes.rows.length > 0 ? vRes.rows[0].full_name : 'Visitor';

    await logSystemAction(req, {
      action: 'ASSIGN_SPOT_HOST',
      entity_type: 'REGISTRATION',
      entity_id: registration_id,
      remarks: `Guard assigned host ${host.name} to spot registration #${registration_id}. ${remarks || ''}`,
    });

    await db.query('COMMIT');

    broadcastSyncEvent('SPOT_HOST_ASSIGNED', {
      registration_id,
      host_id,
      host_name: host.name,
      visitor_name: visitorName,
      pass_code: reg.pass_code,
      status: 'PENDING_L1',
      assigned_by_guard: req.user.name,
      timestamp: new Date(),
    });

    res.json({
      success: true,
      message: `Assigned ${host.name} (${host.role === 'PRO' ? 'PRO' : 'Host'}) to spot registration. Approval notification sent!`,
      registration: reg,
    });
  } catch (err) {
    await db.query('ROLLBACK');
    console.error('Error assigning host to spot registration:', err);
    res.status(500).json({ success: false, message: 'Failed to assign host to spot registration.' });
  }
}

// Get Top 20 Recent Gate Lookups / Verified Passes
async function getRecentGateLookups(req, res) {
  try {
    const result = await db.query(
      `SELECT r.id, r.pass_code, r.status, v.visitor_category, r.created_at,
              v.full_name as visitor_name, v.phone as visitor_phone, v.vehicle_no,
              COALESCE(gl.timestamp, r.created_at) as last_activity
       FROM registrations r
       JOIN visitors v ON r.visitor_id = v.id
       LEFT JOIN (
         SELECT registration_id, MAX(timestamp) as timestamp 
         FROM gate_logs 
         GROUP BY registration_id
       ) gl ON gl.registration_id = r.id
       ORDER BY last_activity DESC
       LIMIT 20`
    );
    res.json({ success: true, recent_passes: result.rows });
  } catch (err) {
    console.error('Error fetching recent gate lookups:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch recent lookups.' });
  }
}

// Get Gatewise Movement Stats & Self-Registered Visitor List for Security Guards
async function getGatewiseStatsAndSelfRegistered(req, res) {
  const gateName = req.query.gateName || 'NORTH_GATE';
  try {
    // 1. Gatewise Movement Logs & Counts for active gate today
    const statsRes = await db.query(
      `SELECT 
         COUNT(*) FILTER (WHERE direction = 'IN') as in_count,
         COUNT(*) FILTER (WHERE direction = 'OUT') as out_count
       FROM gate_logs
       WHERE gate_name = $1 AND timestamp >= CAST(CURRENT_DATE AS TIMESTAMP)`,
      [gateName]
    );

    const logsRes = await db.query(
      `SELECT gl.*, 
              v.full_name as visitor_name, v.phone as visitor_phone,
              u.name as guard_name, u.role as guard_role
       FROM gate_logs gl
       JOIN registrations r ON gl.registration_id = r.id
       JOIN visitors v ON r.visitor_id = v.id
       LEFT JOIN users u ON gl.recorded_by_guard_id = u.id
       WHERE gl.gate_name = $1
       ORDER BY gl.id DESC
       LIMIT 100`,
      [gateName]
    );

    // 2. Self-Registered / Spot Visitors List & Count
    const selfRegRes = await db.query(
      `SELECT r.id, r.pass_code, r.status, r.registration_type, r.created_at,
              v.full_name as visitor_name, v.phone as visitor_phone, v.visitor_category,
              u.name as host_name
       FROM registrations r
       JOIN visitors v ON r.visitor_id = v.id
       LEFT JOIN users u ON r.host_id = u.id
       WHERE r.registration_type = 'SPOT_REGISTRATION'
       ORDER BY r.id DESC
       LIMIT 100`
    );

    res.json({
      success: true,
      gate_name: gateName,
      gate_in_count: parseInt(statsRes.rows[0]?.in_count || 0),
      gate_out_count: parseInt(statsRes.rows[0]?.out_count || 0),
      gate_movement_list: logsRes.rows,
      self_registered_count: selfRegRes.rows.length,
      self_registered_list: selfRegRes.rows,
    });
  } catch (err) {
    console.error('Error fetching gatewise stats:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch gatewise stats.' });
  }
}

// 4. Get Invited Visitors (+8 hours upcoming & already checked-in) with search
async function getInvitedVisitors(req, res) {
  try {
    // Run systematic checkouts check first
    try {
      await checkSystematicCheckouts();
    } catch (e) {
      console.warn('Systematic checkouts check warning:', e.message);
    }

    const { search = '' } = req.query;
    const cleanSearch = String(search).trim();

    let queryParams = [];
    let whereClauses = [];

    // Filter 1: Valid time window (+8 hours upcoming, but not before 5 AM of arrival date) OR already checked-in visitors
    // Point 6 & 7: Once SAT-8 hours comes (not preceding 5 AM), show in list with 'Yet to Arrive'
    whereClauses.push(`(
      (
        r.status IN ('APPROVED', 'INSIDE_CAMPUS')
        AND r.pass_code IS NOT NULL
        AND r.registration_type NOT IN ('DELIVERY_COURIER')
        AND COALESCE(v.visitor_category, '') NOT IN ('MAID', 'DELIVERY')
        AND CURRENT_TIMESTAMP >= GREATEST(r.valid_from - INTERVAL '8 hours', DATE_TRUNC('day', r.valid_from) + INTERVAL '5 hours')
        AND (
          r.valid_until >= (CURRENT_TIMESTAMP - INTERVAL '1 hour')
          OR r.status = 'INSIDE_CAMPUS'
          OR r.presence_status IN ('currently_inside', 'over_stayed')
        )
      )
      OR (
        r.status = 'INSIDE_CAMPUS'
        OR r.presence_status = 'currently_inside'
        OR r.presence_status = 'over_stayed'
        OR ((r.lifecycle_status = 'CHECKED-IN' OR r.first_entry_at IS NOT NULL) AND r.valid_until >= (CURRENT_TIMESTAMP - INTERVAL '4 hours'))
      )
    )`);

    // Filter 2: Search by visitor name, last 4 digits phone, or vehicle number, or passcode
    if (cleanSearch) {
      queryParams.push(`%${cleanSearch}%`);
      const searchIdx = queryParams.length;
      whereClauses.push(`(
        v.full_name ILIKE $${searchIdx}
        OR v.phone ILIKE $${searchIdx}
        OR v.phone LIKE '%' || $${searchIdx}
        OR COALESCE(v.vehicle_no, '') ILIKE $${searchIdx}
        OR COALESCE(r.vehicle_no, '') ILIKE $${searchIdx}
        OR COALESCE(rv.plate_number, '') ILIKE $${searchIdx}
        OR r.pass_code ILIKE $${searchIdx}
      )`);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    const sql = `
      SELECT * FROM (
        SELECT DISTINCT ON (COALESCE(r.pass_code, CAST(r.id AS VARCHAR)))
          r.*,
          v.full_name as visitor_name,
          v.phone as visitor_phone,
          v.email as visitor_email,
          v.gender as visitor_gender,
          v.photo_url,
          v.id_type,
          v.id_number,
          v.id_card_number,
          v.id_card_image_url,
          v.visitor_category,
          v.company_name,
          v.vehicle_no as visitor_vehicle_no,
          u.name as host_name,
          u.phone as host_phone,
          u.flat_info as host_flat_info,
          rv.plate_number as registered_plate_number,
          rv.vehicle_type as registered_vehicle_type
        FROM registrations r
        JOIN visitors v ON r.visitor_id = v.id
        LEFT JOIN users u ON r.host_id = u.id
        LEFT JOIN registration_vehicles rv ON rv.registration_id = r.id
        ${whereSql}
        ORDER BY COALESCE(r.pass_code, CAST(r.id AS VARCHAR)), r.id DESC
      ) sub
      ORDER BY sub.id DESC
      LIMIT 150
    `;

    const result = await db.query(sql, queryParams);

    const seenPassCodes = new Set();
    const uniqueRows = result.rows.filter((row) => {
      const code = row.pass_code || `id_${row.id}`;
      if (seenPassCodes.has(code)) return false;
      seenPassCodes.add(code);
      return true;
    });

    // Fetch multiple vehicles (Point 3: up to 5) for all registrations
    const regIds = uniqueRows.map(r => r.id);
    let vehiclesByReg = {};
    if (regIds.length > 0) {
      try {
        const vRes = await db.query(
          `SELECT registration_id, plate_number, vehicle_type, driver_name, driver_phone 
           FROM registration_vehicles 
           WHERE registration_id = ANY($1::int[]) 
           LIMIT 500`,
          [regIds]
        );
        for (const v of vRes.rows) {
          if (!vehiclesByReg[v.registration_id]) vehiclesByReg[v.registration_id] = [];
          if (vehiclesByReg[v.registration_id].length < 5) {
            vehiclesByReg[v.registration_id].push(v);
          }
        }
      } catch (ve) {}
    }

    const visitors = uniqueRows.map((row) => {
      const computed = computeVisitorStatuses(row);
      const maskedHostPhone = row.host_phone ? row.host_phone.replace(/(\+\d{2}\s?\d{2})\d{4}(\d{4})/, '$1****$2') : '';

      // Point 1: Mask visitor's phone number all but last 4 digits (e.g. ******1234)
      const rawVisitorPhone = String(row.visitor_phone || '').trim();
      const cleanDigits = rawVisitorPhone.replace(/\D/g, '');
      const last4Digits = cleanDigits.slice(-4) || '****';
      const maskedVisitorPhone = `******${last4Digits}`;

      // Point 3: Up to 5 vehicles with plate number and vehicle type
      const regVehicles = vehiclesByReg[row.id] || [];
      if (regVehicles.length === 0 && (row.registered_plate_number || row.vehicle_no || row.visitor_vehicle_no)) {
        regVehicles.push({
          plate_number: row.registered_plate_number || row.vehicle_no || row.visitor_vehicle_no,
          vehicle_type: row.registered_vehicle_type || row.vehicle_type || 'Car'
        });
      }
      const vehicleDetailsStr = regVehicles.length > 0
        ? regVehicles.map(v => `${v.plate_number}${v.vehicle_type ? ` (${v.vehicle_type})` : ''}`).join(', ')
        : (row.vehicle_no || row.registered_plate_number || row.visitor_vehicle_no || 'None');

      return {
        ...row,
        ...computed,
        // Point 1: Masked phone for guards
        visitor_phone: maskedVisitorPhone,
        visitor_phone_masked: maskedVisitorPhone,
        host_phone_masked: maskedHostPhone,
        // Point 2: Aadhaar visibility to Guards is NOT required
        id_number: null,
        id_card_number: null,
        id_card_image_url: null,
        // Point 3: Up to 5 vehicles
        vehicles: regVehicles,
        vehicle_details: vehicleDetailsStr,
      };
    });

    res.json({
      success: true,
      count: visitors.length,
      visitors,
    });
  } catch (err) {
    console.error('Error fetching invited visitors:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch invited visitors.' });
  }
}

// 5. Guard restricted edit: ONLY edit 'number of people' and 'vehicle details'
async function updateVisitorGateDetails(req, res) {
  const { id } = req.params;
  const { adult_men_count, adult_women_count, boys_count, girls_count, children_count, vehicle_no, vehicle_type } = req.body;

  try {
    const regRes = await db.query(
      `SELECT r.*, v.id as visitor_id, v.full_name as visitor_name FROM registrations r JOIN visitors v ON r.visitor_id = v.id WHERE r.id = $1`,
      [id]
    );

    if (regRes.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Registration not found.' });
    }

    const reg = regRes.rows[0];

    const men = adult_men_count !== undefined ? Math.max(0, parseInt(adult_men_count) || 0) : reg.adult_men_count;
    const women = adult_women_count !== undefined ? Math.max(0, parseInt(adult_women_count) || 0) : reg.adult_women_count;
    const boys = boys_count !== undefined ? Math.max(0, parseInt(boys_count) || 0) : (reg.boys_count || 0);
    const girls = girls_count !== undefined ? Math.max(0, parseInt(girls_count) || 0) : (reg.girls_count || 0);
    const kids = children_count !== undefined ? Math.max(0, parseInt(children_count) || 0) : (boys + girls);
    const total = men + women + boys + girls;

    const newVehicleNo = vehicle_no !== undefined ? String(vehicle_no).trim() : reg.vehicle_no;

    await db.query(
      `UPDATE registrations 
       SET adult_men_count = $1, 
           adult_women_count = $2, 
           children_count = $3, 
           boys_count = $4, 
           girls_count = $5, 
           person_count = $6,
           vehicle_no = $7
       WHERE id = $8`,
      [men, women, kids, boys, girls, total, newVehicleNo, id]
    );

    if (Array.isArray(req.body.vehicles)) {
      await db.query('DELETE FROM registration_vehicles WHERE registration_id = $1', [id]);
      const validVehs = req.body.vehicles.slice(0, 5).filter(v => v.plate_number && String(v.plate_number).trim() !== '');
      for (const veh of validVehs) {
        const maxRv = await db.query('SELECT COALESCE(MAX(id), 0) + 1 as next_id FROM registration_vehicles');
        const nextRvId = parseInt(maxRv.rows[0].next_id, 10);
        const vType = (veh.vehicle_type && veh.vehicle_type !== 'Select') ? veh.vehicle_type : 'Two-Wheeler';
        await db.query(
          `INSERT INTO registration_vehicles (id, registration_id, plate_number, vehicle_type, driver_name, driver_phone)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [nextRvId, id, veh.plate_number.trim(), vType, veh.driver_name || '', veh.driver_phone || '']
        );
      }
      if (validVehs.length > 0) {
        const firstPlate = validVehs[0].plate_number.trim();
        await db.query('UPDATE registrations SET vehicle_no = $1 WHERE id = $2', [firstPlate, id]);
        await db.query('UPDATE visitors SET vehicle_no = $1 WHERE id = $2', [firstPlate, reg.visitor_id]);
      }
    } else if (newVehicleNo !== undefined) {
      await db.query(`UPDATE visitors SET vehicle_no = $1 WHERE id = $2`, [newVehicleNo, reg.visitor_id]);
      
      const rvCheck = await db.query(`SELECT id FROM registration_vehicles WHERE registration_id = $1 LIMIT 1`, [id]);
      if (rvCheck.rows.length > 0) {
        await db.query(
          `UPDATE registration_vehicles SET plate_number = $1, vehicle_type = COALESCE($2, vehicle_type) WHERE id = $3`,
          [newVehicleNo, vehicle_type || null, rvCheck.rows[0].id]
        );
      } else if (newVehicleNo) {
        const maxRv = await db.query('SELECT COALESCE(MAX(id), 0) + 1 as next_id FROM registration_vehicles');
        const nextRvId = parseInt(maxRv.rows[0].next_id, 10);
        await db.query(
          `INSERT INTO registration_vehicles (id, registration_id, plate_number, vehicle_type) VALUES ($1, $2, $3, $4)`,
          [nextRvId, id, newVehicleNo, vehicle_type || 'Car']
        );
      }
    }

    await logSystemAction(req, {
      action: 'GUARD_EDIT_VISITOR_DETAILS',
      entity_type: 'REGISTRATION',
      entity_id: id,
      status: 'SUCCESS',
      remarks: `Guard updated people count (Men:${men}, Women:${women}, Kids:${kids}, Total:${total}) and vehicle (${newVehicleNo || 'None'}) for ${reg.visitor_name}`
    });

    broadcastSyncEvent('VISITOR_DETAILS_UPDATED', {
      registration_id: id,
      total_count: total,
      adult_men_count: men,
      adult_women_count: women,
      children_count: kids,
      boys_count: boys,
      girls_count: girls,
      vehicle_no: newVehicleNo,
    });

    res.json({
      success: true,
      message: 'Visitor details updated successfully.',
      updated: {
        id,
        adult_men_count: men,
        adult_women_count: women,
        children_count: kids,
        boys_count: boys,
        girls_count: girls,
        person_count: total,
        vehicle_no: newVehicleNo,
      }
    });
  } catch (err) {
    console.error('Error updating visitor gate details:', err);
    res.status(500).json({ success: false, message: 'Failed to update visitor details.' });
  }
}

module.exports = {
  verifyGatePass,
  processGateMovement,
  getVisitorsInsideCampus,
  getSpotRegistrationsQueue,
  assignHostToSpotRegistration,
  getRecentGateLookups,
  getGatewiseStatsAndSelfRegistered,
  getInvitedVisitors,
  updateVisitorGateDetails,
  computeVisitorStatuses,
};
