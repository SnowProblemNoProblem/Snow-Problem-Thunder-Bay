const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const twilio = require('twilio');

const app = express();
app.use(cors());
app.use(express.json());

// Serve the frontend index.html directly from the same folder
app.use(express.static(__dirname));

// =========================================================================
// CONFIGURATION: Set these in your hosting dashboard (e.g., Render Env Vars)
// =========================================================================
const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID || 'ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
const TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN || 'your_twilio_auth_token';
const TWILIO_PHONE_NUMBER = process.env.TWILIO_PHONE_NUMBER || '+18075550100';

const client = twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);

// Persistent storage file path
const DATA_FILE = path.join(__dirname, 'route-data.json');

const DEFAULT_DATA = {
  plow: { lat: 48.4315, lng: -89.2280, updatedAt: new Date().toISOString() },
  stops: [
    { id: 1, address: '100 Red River Rd, Thunder Bay', customer: 'Marcus Vance', phone: '+18075550142', notes: 'Cleared at 11:45 AM', status: 'completed', etaMins: 0, smsSent: true, lat: 48.4352, lng: -89.2225 },
    { id: 2, address: '285 Algoma St S, Thunder Bay', customer: 'Elena Rostova', phone: '+18075550188', notes: '2 SUVs in driveway', status: 'alerted', etaMins: 12, smsSent: true, lat: 48.4278, lng: -89.2338 },
    { id: 3, address: '900 Memorial Ave, Thunder Bay', customer: 'David Miller', phone: '+18075550199', notes: 'Commercial front lot', status: 'alerted', etaMins: 20, smsSent: true, lat: 48.4135, lng: -89.2412 },
    { id: 4, address: '420 Arthur St W, Thunder Bay', customer: 'Claire Beaumont', phone: '+18075550123', notes: 'Sidewalk + double driveway', status: 'upcoming', etaMins: 32, smsSent: false, lat: 48.3822, lng: -89.2685 },
    { id: 5, address: '1200 Oliver Rd, Thunder Bay', customer: 'Nadia Okafor', phone: '+18075550177', notes: 'Salt apron after clearing', status: 'upcoming', etaMins: 46, smsSent: false, lat: 48.4195, lng: -89.2760 }
  ]
};

function loadData() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = fs.readFileSync(DATA_FILE, 'utf8');
      return JSON.parse(raw);
    }
  } catch (err) {
    console.error('Error reading route-data.json, using defaults:', err.message);
  }
  saveData(DEFAULT_DATA);
  return DEFAULT_DATA;
}

function saveData(data) {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2), 'utf8');
  } catch (err) {
    console.error('Error saving route-data.json:', err.message);
  }
}

let appState = loadData();

// Helper: Calculate estimated driving minutes in Thunder Bay
function estimateMinutesAway(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  const roadDistanceKm = R * c * 1.3;
  const avgPlowSpeedKmh = 28;
  return Math.round((roadDistanceKm / avgPlowSpeedKmh) * 60);
}

// Helper: Send SMS via Twilio
async function send20MinSmsAlert(stop, etaMins) {
  const messageBody = `Snow Problem Thunder Bay: Our plow is ~${etaMins} mins away from ${stop.address}. Please move any vehicles from your driveway! Snow flurries? No worries!`;

  try {
    if (TWILIO_ACCOUNT_SID.startsWith('ACxxx')) {
      console.log(`[SIMULATED SMS to ${stop.phone}]: ${messageBody}`);
      return { success: true, simulated: true };
    }
    const msg = await client.messages.create({
      body: messageBody,
      from: TWILIO_PHONE_NUMBER,
      to: stop.phone
    });
    console.log(`[TWILIO SMS SENT] SID: ${msg.sid} -> ${stop.phone}`);
    return { success: true, sid: msg.sid };
  } catch (err) {
    console.error(`[TWILIO ERROR for ${stop.phone}]:`, err.message);
    return { success: false, error: err.message };
  }
}

// 1. Get current saved route, tracked phones, and live plow coordinates
app.get('/api/route', (req, res) => {
  res.json(appState);
});

// 2. Save updated route stops & phone numbers permanently to route-data.json
app.post('/api/route', (req, res) => {
  if (Array.isArray(req.body.stops)) {
    appState.stops = req.body.stops;
    saveData(appState);
    console.log(`[SAVED] Updated route with ${appState.stops.length} stops.`);
  }
  res.json({ ok: true, count: appState.stops.length });
});

// 3. Receive live GPS coordinates from driver's phone & check 20-minute window
app.post('/api/gps', async (req, res) => {
  const { lat, lng } = req.body;
  if (typeof lat !== 'number' || typeof lng !== 'number') {
    return res.status(400).json({ error: 'Valid lat and lng required' });
  }

  appState.plow = { lat, lng, updatedAt: new Date().toISOString() };
  let cumulativeMins = 0;
  let prevLat = lat;
  let prevLng = lng;
  const triggeredAlerts = [];

  for (const stop of appState.stops) {
    if (stop.status === 'completed') continue;

    const legMins = estimateMinutesAway(prevLat, prevLng, stop.lat, stop.lng);
    cumulativeMins += legMins;
    stop.etaMins = cumulativeMins;

    if (cumulativeMins <= 20 && !stop.smsSent) {
      stop.smsSent = true;
      stop.status = 'alerted';
      const result = await send20MinSmsAlert(stop, cumulativeMins);
      triggeredAlerts.push({ phone: stop.phone, address: stop.address, etaMins: cumulativeMins, result });
    }

    cumulativeMins += 6;
    prevLat = stop.lat;
    prevLng = stop.lng;
  }

  saveData(appState);
  res.json({ ok: true, plow: appState.plow, triggeredAlerts, stops: appState.stops });
});

// 4. Manual SMS trigger ("Text Now" button)
app.post('/api/sms/send', async (req, res) => {
  const { stop } = req.body;
  if (!stop || !stop.phone) {
    return res.status(400).json({ error: 'Stop with phone number required' });
  }
  const result = await send20MinSmsAlert(stop, stop.etaMins || 20);
  res.json(result);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Snow Problem Thunder Bay Server running on port ${PORT}`);
});
