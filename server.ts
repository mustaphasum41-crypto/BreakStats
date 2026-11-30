import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';
import type { BreakRecord, BreakType, DashboardState, FloorId, SME } from './src/types.ts';

const PORT = 3000;
const FLOOR_CAPACITY_LIMIT = 4;
const SHORT_BREAK_MINUTES = 20;
const LUNCH_BREAK_MINUTES = 70;
const RESET_HOUR = 7;

const DATA_DIR = path.resolve(process.cwd(), 'data');
const STATE_FILE = path.join(DATA_DIR, 'break-state.json');

const DEFAULT_ADMIN_USERNAME = 'Admin';
const DEFAULT_ADMIN_SCRYPT =
  'eb298585e4a298bf967859d1c35dc2fe:20eea0c8a1ccaf8b04ff76f8d1d06ade68be3972f31762105cbea643e79143dbefdcd4d64a33defa517c36fcc548a73f99262f03d2b8b86853777a6b0488d1d1';

const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;

const INITIAL_SME_NAMES = [
  'Elena Rostova',
  'Marcus Vance',
  'Priya Nair',
  'David Chen',
  'Sofia Alvarez',
  'Liam O’Connor',
  'Amara Okafor',
  'Noah Lindqvist',
  'Hannah Kim',
  'Tariq Hassan',
];

interface PersistedState {
  smes: SME[];
  breaks: BreakRecord[];
  operationalDay: string;
  lastResetAt: number;
  officeTimezone: string;
}

function isValidTimeZone(tz: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function getOperationalDay(nowMs: number, timeZone: string): string {
  const safeTz = isValidTimeZone(timeZone) ? timeZone : 'UTC';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: safeTz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false,
  }).formatToParts(new Date(nowMs));

  const map: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = part.value;
    }
  }

  const year = Number(map.year);
  const month = Number(map.month);
  const day = Number(map.day);
  const hour = Number(map.hour) % 24;

  if (hour >= RESET_HOUR) {
    return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }

  const prevDate = new Date(Date.UTC(year, month - 1, day) - 24 * 60 * 60 * 1000);
  const py = prevDate.getUTCFullYear();
  const pm = prevDate.getUTCMonth() + 1;
  const pd = prevDate.getUTCDate();
  return `${String(py).padStart(4, '0')}-${String(pm).padStart(2, '0')}-${String(pd).padStart(2, '0')}`;
}

function createInitialState(): PersistedState {
  const now = Date.now();
  const defaultTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  return {
    smes: INITIAL_SME_NAMES.map((name) => ({
      id: crypto.randomUUID(),
      name,
      createdAt: now,
    })),
    breaks: [],
    operationalDay: getOperationalDay(now, defaultTz),
    lastResetAt: now,
    officeTimezone: defaultTz,
  };
}

function loadState(): PersistedState {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    if (!fs.existsSync(STATE_FILE)) {
      const initial = createInitialState();
      saveState(initial);
      return initial;
    }
    const raw = fs.readFileSync(STATE_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Partial<PersistedState>;
    if (!Array.isArray(parsed.smes) || !Array.isArray(parsed.breaks)) {
      const initial = createInitialState();
      saveState(initial);
      return initial;
    }
    const tz =
      typeof parsed.officeTimezone === 'string' && isValidTimeZone(parsed.officeTimezone)
        ? parsed.officeTimezone
        : Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    return {
      smes: parsed.smes,
      breaks: parsed.breaks,
      operationalDay:
        typeof parsed.operationalDay === 'string'
          ? parsed.operationalDay
          : getOperationalDay(Date.now(), tz),
      lastResetAt: typeof parsed.lastResetAt === 'number' ? parsed.lastResetAt : Date.now(),
      officeTimezone: tz,
    };
  } catch {
    const initial = createInitialState();
    saveState(initial);
    return initial;
  }
}

function saveState(state: PersistedState): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  const tempFile = `${STATE_FILE}.tmp`;
  fs.writeFileSync(tempFile, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tempFile, STATE_FILE);
}

let state: PersistedState = loadState();
let timezoneLockedFromClient = false;

function reconcileState(requestedTz?: string): boolean {
  let dirty = false;
  const now = Date.now();

  if (requestedTz && isValidTimeZone(requestedTz) && !timezoneLockedFromClient) {
    if (state.officeTimezone !== requestedTz) {
      state.officeTimezone = requestedTz;
      state.operationalDay = getOperationalDay(now, state.officeTimezone);
      dirty = true;
    }
    timezoneLockedFromClient = true;
  }

  const currentOpDay = getOperationalDay(now, state.officeTimezone);
  if (state.operationalDay !== currentOpDay) {
    state.breaks = [];
    state.operationalDay = currentOpDay;
    state.lastResetAt = now;
    dirty = true;
  }

  for (const record of state.breaks) {
    if (record.status === 'Active' && record.endsAt <= now) {
      record.status = 'Completed';
      record.endedAt = record.endsAt;
      record.endReason = 'Timer Completed';
      dirty = true;
    }
  }

  if (dirty) {
    saveState(state);
  }
  return dirty;
}

function verifyAdminPassword(candidate: string): boolean {
  const configuredPassword = process.env.ADMIN_PASSWORD;
  if (configuredPassword && configuredPassword.length > 0) {
    const a = Buffer.from(candidate, 'utf8');
    const b = Buffer.from(configuredPassword, 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  const [salt, storedHash] = DEFAULT_ADMIN_SCRYPT.split(':');
  const derived = crypto.scryptSync(candidate, salt, 64);
  const storedBuf = Buffer.from(storedHash, 'hex');
  if (derived.length !== storedBuf.length) return false;
  return crypto.timingSafeEqual(derived, storedBuf);
}

function createAdminToken(username: string): string {
  const payload = {
    sub: username,
    role: 'admin',
    exp: Date.now() + SESSION_TTL_MS,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${signature}`;
}

function verifyAdminToken(token: string): boolean {
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [encoded, providedSig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(encoded)
    .digest('base64url');

  const a = Buffer.from(providedSig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;

  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as {
      role?: string;
      exp?: number;
    };
    return payload.role === 'admin' && typeof payload.exp === 'number' && payload.exp > Date.now();
  } catch {
    return false;
  }
}

function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Admin authentication required.' });
    return;
  }
  const token = authHeader.slice('Bearer '.length).trim();
  if (!verifyAdminToken(token)) {
    res.status(401).json({ error: 'Admin session expired or invalid. Please sign in again.' });
    return;
  }
  next();
}

function getDashboardPayload(): DashboardState {
  return {
    smes: [...state.smes].sort((a, b) => a.name.localeCompare(b.name)),
    breaks: [...state.breaks].sort((a, b) => b.startedAt - a.startedAt),
    operationalDay: state.operationalDay,
    lastResetAt: state.lastResetAt,
    officeTimezone: state.officeTimezone,
    serverTime: Date.now(),
    floorCapacityLimit: FLOOR_CAPACITY_LIMIT,
  };
}

async function startServer(): Promise<void> {
  const app = express();
  app.use(express.json({ limit: '64kb' }));

  // Background check every 15s for break expiration & 7:00 AM daily reset
  setInterval(() => {
    reconcileState();
  }, 15_000);

  app.get('/api/state', (req: Request, res: Response) => {
    const tz = typeof req.query.tz === 'string' ? req.query.tz : undefined;
    reconcileState(tz);
    res.json(getDashboardPayload());
  });

  app.post('/api/breaks', (req: Request, res: Response) => {
    reconcileState();
    const { smeId, breakType, floor } = req.body as {
      smeId?: unknown;
      breakType?: unknown;
      floor?: unknown;
    };

    if (typeof smeId !== 'string' || !smeId.trim()) {
      res.status(400).json({ error: 'Please select an SME from the roster.' });
      return;
    }

    if (breakType !== 'short' && breakType !== 'lunch') {
      res.status(400).json({ error: 'Please choose a valid break type (Short or Lunch).' });
      return;
    }

    if (floor !== '3rd' && floor !== '4th') {
      res.status(400).json({ error: 'Please select either 3rd Floor or 4th Floor.' });
      return;
    }

    const sme = state.smes.find((item) => item.id === smeId);
    if (!sme) {
      res.status(404).json({ error: 'Selected SME was not found in the roster.' });
      return;
    }

    const existingActiveForSme = state.breaks.find(
      (b) => b.smeId === sme.id && b.status === 'Active',
    );
    if (existingActiveForSme) {
      res.status(409).json({
        error: `${sme.name} is already on an active break on the ${existingActiveForSme.floor} Floor.`,
      });
      return;
    }

    const floorActiveCount = state.breaks.filter(
      (b) => b.floor === floor && b.status === 'Active',
    ).length;

    if (floorActiveCount >= FLOOR_CAPACITY_LIMIT) {
      res.status(409).json({
        code: 'FLOOR_FULL',
        error:
          'This floor is currently at full capacity (4/4). Please wait until a colleague returns or select the other floor.',
      });
      return;
    }

    const durationMinutes =
      breakType === 'short' ? SHORT_BREAK_MINUTES : LUNCH_BREAK_MINUTES;
    const now = Date.now();
    const newBreak: BreakRecord = {
      id: crypto.randomUUID(),
      smeId: sme.id,
      smeName: sme.name,
      breakType: breakType as BreakType,
      floor: floor as FloorId,
      durationMinutes,
      startedAt: now,
      endsAt: now + durationMinutes * 60 * 1000,
      endedAt: null,
      status: 'Active',
      endReason: null,
    };

    state.breaks.unshift(newBreak);
    saveState(state);

    res.status(201).json({
      record: newBreak,
      state: getDashboardPayload(),
    });
  });

  app.post('/api/breaks/:id/end', (req: Request, res: Response) => {
    reconcileState();
    const { id } = req.params;
    const record = state.breaks.find((b) => b.id === id);
    if (!record) {
      res.status(404).json({ error: 'Break record not found.' });
      return;
    }
    if (record.status === 'Completed') {
      res.json({ record, state: getDashboardPayload() });
      return;
    }

    record.status = 'Completed';
    record.endedAt = Date.now();
    record.endReason = 'Early Return';
    saveState(state);

    res.json({
      record,
      state: getDashboardPayload(),
    });
  });

  app.post('/api/admin/login', (req: Request, res: Response) => {
    const { username, password } = req.body as {
      username?: unknown;
      password?: unknown;
    };

    const expectedUsername = process.env.ADMIN_USERNAME || DEFAULT_ADMIN_USERNAME;
    if (
      typeof username !== 'string' ||
      typeof password !== 'string' ||
      username.trim() !== expectedUsername ||
      !verifyAdminPassword(password)
    ) {
      res.status(401).json({ error: 'Invalid username or password.' });
      return;
    }

    const token = createAdminToken(expectedUsername);
    res.json({
      token,
      username: expectedUsername,
    });
  });

  app.get('/api/admin/verify', requireAdmin, (_req: Request, res: Response) => {
    res.json({ valid: true });
  });

  app.post('/api/admin/smes', requireAdmin, (req: Request, res: Response) => {
    reconcileState();
    const { name } = req.body as { name?: unknown };
    if (typeof name !== 'string') {
      res.status(400).json({ error: 'Please enter a valid employee name.' });
      return;
    }
    const trimmed = name.trim().replace(/\s+/g, ' ');
    if (trimmed.length < 2 || trimmed.length > 60) {
      res.status(400).json({ error: 'SME name must be between 2 and 60 characters.' });
      return;
    }

    const duplicate = state.smes.some(
      (item) => item.name.toLowerCase() === trimmed.toLowerCase(),
    );
    if (duplicate) {
      res.status(409).json({ error: `"${trimmed}" is already in the SME roster.` });
      return;
    }

    const sme: SME = {
      id: crypto.randomUUID(),
      name: trimmed,
      createdAt: Date.now(),
    };

    state.smes.push(sme);
    saveState(state);

    res.status(201).json({
      sme,
      state: getDashboardPayload(),
    });
  });

  app.delete('/api/admin/smes/:id', requireAdmin, (req: Request, res: Response) => {
    reconcileState();
    const { id } = req.params;
    const index = state.smes.findIndex((item) => item.id === id);
    if (index === -1) {
      res.status(404).json({ error: 'SME not found in roster.' });
      return;
    }

    const [removed] = state.smes.splice(index, 1);
    const now = Date.now();
    for (const record of state.breaks) {
      if (record.smeId === id && record.status === 'Active') {
        record.status = 'Completed';
        record.endedAt = now;
        record.endReason = 'Admin Override';
      }
    }
    saveState(state);

    res.json({
      removed,
      state: getDashboardPayload(),
    });
  });

  app.post('/api/admin/breaks/:id/force-end', requireAdmin, (req: Request, res: Response) => {
    reconcileState();
    const { id } = req.params;
    const record = state.breaks.find((b) => b.id === id);
    if (!record) {
      res.status(404).json({ error: 'Break record not found.' });
      return;
    }
    if (record.status === 'Active') {
      record.status = 'Completed';
      record.endedAt = Date.now();
      record.endReason = 'Admin Override';
      saveState(state);
    }

    res.json({
      record,
      state: getDashboardPayload(),
    });
  });

  app.post('/api/admin/reset-day', requireAdmin, (_req: Request, res: Response) => {
    const now = Date.now();
    state.breaks = [];
    state.operationalDay = getOperationalDay(now, state.officeTimezone);
    state.lastResetAt = now;
    saveState(state);

    res.json({
      state: getDashboardPayload(),
    });
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`BreakDesk server listening on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start BreakDesk server:', err);
  process.exit(1);
});
