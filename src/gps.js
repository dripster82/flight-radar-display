// Reads position fixes from gpsd (the GPS service on the Pi) over its local JSON socket.
// Keeps reconnecting, so it does not matter if gpsd starts later or the GPS is unplugged.
const net = require('node:net');
const { execFile } = require('node:child_process');

const PORT = Number(process.env.GPSD_PORT) || 2947;
const RECONNECT_MS = 10000;

// The u-blox 7 stick has no backup battery, so it forgets the satellites at every power-off and
// searches the whole sky blind: 5 to 15 minutes before a first fix. Telling it roughly where it is
// and the exact time (UBX-AID-INI) lets it look for the right satellites straight away. This is
// sent once per connection to the stick, only before it has a fix and only once the Pi's clock
// has been set from the internet (a wrong time would slow it down instead).
const GPS_EPOCH_MS = Date.UTC(1980, 0, 6);
const LEAP_SECONDS = 18; // GPS time runs this far ahead of UTC (unchanged since 2017)
const WEEK_MS = 7 * 24 * 3600 * 1000;

function aidPacket(position, now = Date.now()) {
  const gpsMs = now - GPS_EPOCH_MS + LEAP_SECONDS * 1000;
  const body = Buffer.alloc(48);
  body.writeInt32LE(Math.round(position.latitude * 1e7), 0);
  body.writeInt32LE(Math.round(position.longitude * 1e7), 4);
  body.writeInt32LE(0, 8);                         // altitude unknown
  body.writeUInt32LE(50 * 1000 * 100, 12);         // position good to 50 km (cm): fine even away from home
  body.writeUInt16LE(Math.floor(gpsMs / WEEK_MS), 18);
  body.writeUInt32LE(gpsMs % WEEK_MS, 20);
  body.writeUInt32LE(2000, 28);                    // time good to 2 s
  body.writeUInt32LE(0x01 | 0x02 | 0x20, 44);      // position valid, time valid, given as latitude/longitude
  const packet = Buffer.concat([Buffer.from([0xb5, 0x62, 0x0b, 0x01, 48, 0]), body, Buffer.alloc(2)]);
  let a = 0, b = 0;
  for (let i = 2; i < packet.length - 2; i++) { a = (a + packet[i]) & 0xff; b = (b + a) & 0xff; }
  packet[packet.length - 2] = a; packet[packet.length - 1] = b;
  return packet.toString('hex');
}

const clockIsSet = () => new Promise((resolve) => execFile('timedatectl', ['show', '-p', 'NTPSynchronized', '--value'],
  { timeout: 5000 }, (err, out) => resolve(!err && out.trim() === 'yes')));

// whereabouts(): the position to give the stick (or null); onAid(text) is told what was done.
function watch(onFix, whereabouts = () => null, onAid = () => {}) {
  let buffer = '';
  let fixed = false, aided = false, device = null;
  const socket = net.connect(PORT, '127.0.0.1');
  async function aid() {
    const position = whereabouts();
    if (aided || fixed || !device || !position || socket.destroyed) return;
    if (!(await clockIsSet())) return void setTimeout(aid, 30000);
    if (aided || fixed || socket.destroyed) return;
    aided = true;
    socket.write(`?DEVICE=${JSON.stringify({ path: device, hexdata: aidPacket(position) })}\n`);
    onAid(`GPS given the time and an approximate position to speed up its first fix`);
  }
  socket.setEncoding('utf8');
  socket.on('connect', () => socket.write('?WATCH={"enable":true,"json":true}\n'));
  socket.on('data', (chunk) => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      let report;
      try { report = JSON.parse(line); } catch { continue; }
      // The aid is in u-blox's own format, so it is only sent to a u-blox device.
      const devices = report.class === 'DEVICES' ? report.devices : report.class === 'DEVICE' ? [report] : [];
      const ublox = devices.find((d) => d.path && /u-blox/i.test(d.driver || ''));
      if (ublox && !device) { device = ublox.path; aid(); }
      // TPV = time/position/velocity; mode 2 or 3 means there is a real fix.
      if (report.class === 'TPV' && report.mode >= 2 && Number.isFinite(report.lat) && Number.isFinite(report.lon)) {
        fixed = true;
        onFix({ latitude: report.lat, longitude: report.lon, accuracy: Number.isFinite(report.eph) ? report.eph : 50 });
      }
    }
  });
  socket.on('error', () => {}); // 'close' follows and schedules the reconnect
  socket.on('close', () => setTimeout(() => watch(onFix, whereabouts, onAid), RECONNECT_MS));
}

module.exports = { watch, aidPacket };
