import { ROUTE_MAPPING, hourBand } from "./route-mapping";
import { neon } from "@neondatabase/serverless";
import crossingCalibration from "../config/crossing-calibration.json";
import {
  createShadowBiasState,
  learnShadowBias,
  shadowEffectiveBias,
  shadowMinutesForSource,
} from "../lib/crossing-calibration";
import {
  buildForecast,
  cameraFor,
  createRecommendation,
  driveTime,
  estimateWait,
  relatedCamerasFor,
  type Checkpoint,
  type Direction,
  type ForecastPoint,
} from "../lib/traffic-engine";

type Env = {
  DATABASE_URL: string;
  ALLOWED_ORIGIN?: string;
  GOOGLE_CLIENT_ID?: string;
  AUTH_REQUIRED?: string;
  MONITOR_API_KEY?: string;
  ALLOWED_EMAILS?: string;
  ALLOWED_DOMAINS?: string;
  TOMTOM_API_KEY?: string;
  MAPBOX_TOKEN?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
};

type CheckpointCaptureReadings = {
  woodlands: { towardsJb: [number, number] | null; towardsSg: [number, number] | null };
  tuas: { towardsJb: [number, number] | null; towardsSg: [number, number] | null };
};

type ApproachId =
  | "woodlands-bke-right"
  | "woodlands-bke-left"
  | "woodlands-road-left"
  | "woodlands-jln-lingkaran-dalam"
  | "woodlands-ah2"
  | "woodlands-bukit-chagar"
  | "woodlands-jb-city-square";
type ApproachRouteOption = {
  id: ApproachId;
  preApproachMinutes: number | null;
  crossingMinutes: number;
  totalMinutes: number;
};
type CrossingCalibration = {
  version: string;
  source: "fresh-checkpoint" | "fallback-bias";
  capturedAt: string | null;
  intercept: number;
  slope: number;
  alpha: number;
  fallbackBiasMinutes: number;
  observedBiasMinutes: number | null;
  effectiveBiasMinutes: number;
  displayOffsetMinutes: number;
  minimumMinutes: number;
  maximumMinutes: number;
};

type CameraPayload = {
  camera_id: string;
  image: string;
  timestamp: string;
};

type TrafficObservationRow = {
  observed_at: string;
  estimated_wait_minutes: number;
  forecast_30_minutes: number | null;
};

type TravelerReportRow = {
  actual_wait_minutes: number;
  estimated_wait_minutes: number | null;
};

type GoogleTokenHeader = {
  alg?: string;
  kid?: string;
  typ?: string;
};

type GoogleTokenPayload = {
  iss?: string;
  aud?: string;
  sub?: string;
  email?: string;
  email_verified?: boolean | string;
  name?: string;
  picture?: string;
  exp?: number;
  hd?: string;
};

type AuthUser = {
  sub: string;
  email: string;
  name: string | null;
  picture: string | null;
  hostedDomain: string | null;
};

type AppSession = {
  token: string;
  expiresAt: string;
};

const SOURCE_URL = "https://api.data.gov.sg/v1/transport/traffic-images";
const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
type ApproachAnchor = { id: ApproachId; latitude: number; longitude: number };
type Coordinate = { latitude: number; longitude: number };
const woodlandsRoutePlans: Record<Direction, { clearance: Coordinate; approaches: ApproachAnchor[] }> = {
  "sg-my": {
    clearance: { latitude: 1.466582, longitude: 103.768091 },
    approaches: [
      { id: "woodlands-bke-right", latitude: 1.429984, longitude: 103.769289 },
      { id: "woodlands-bke-left", latitude: 1.429984, longitude: 103.769289 },
      { id: "woodlands-road-left", latitude: 1.428949, longitude: 103.761972 },
    ],
  },
  "my-sg": {
    clearance: { latitude: 1.4430746, longitude: 103.7683229 },
    approaches: [
      { id: "woodlands-jln-lingkaran-dalam", latitude: 1.472085, longitude: 103.7651 },
      { id: "woodlands-ah2", latitude: 1.482406, longitude: 103.7832 },
      { id: "woodlands-bukit-chagar", latitude: 1.46734, longitude: 103.7658 },
      { id: "woodlands-jb-city-square", latitude: 1.465356, longitude: 103.7702 },
    ],
  },
};
const checkpoints: Checkpoint[] = ["Woodlands", "Tuas"];
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
let googleKeysCache: { expiresAt: number; keys: JsonWebKey[] } | null = null;
let authTablesReady: Promise<void> | null = null;
let approachTripTableReady: Promise<void> | null = null;
let checkpointCaptureTableReady: Promise<void> | null = null;
const approachRouteCache = new Map<string, { expiresAt: number; routes: ApproachRouteOption[]; calibration: CrossingCalibration }>();

function corsHeaders(env: Env) {
  return {
    "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN ?? "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Monitor-Key",
  };
}

function json(env: Env, body: unknown, init: ResponseInit = {}) {
  return Response.json(body, {
    ...init,
    headers: {
      ...corsHeaders(env),
      "Cache-Control": "no-store",
      ...init.headers,
    },
  });
}

function condition(wait: number) {
  if (wait <= 35) return "Light";
  if (wait <= 60) return "Moderate";
  return "Heavy";
}

function trend(current: number, next: number) {
  if (next <= current - 5) return { label: "Queue easing", tone: "good" };
  if (next >= current + 5) return { label: "Queue building", tone: "warn" };
  return { label: "Holding steady", tone: "neutral" };
}

function parseDirection(value: string | null): Direction {
  return value === "my-sg" ? "my-sg" : "sg-my";
}

function parseReportDirection(value: unknown): Direction | null {
  return value === "sg-my" || value === "my-sg" ? value : null;
}

function parseCheckpoint(value: unknown): Checkpoint | null {
  return value === "Woodlands" || value === "Tuas" ? value : null;
}

function parseMinutes(value: unknown) {
  const minutes = Number(value);
  if (!Number.isFinite(minutes)) return null;
  const rounded = Math.round(minutes);
  if (rounded < 5 || rounded > 240) return null;
  return rounded;
}

function parseTripMinutes(value: unknown) {
  const minutes = Number(value);
  if (!Number.isFinite(minutes)) return null;
  const rounded = Math.round(minutes);
  if (rounded < 1 || rounded > 480) return null;
  return rounded;
}

function parseCoordinate(value: unknown) {
  const coordinate = Number(value);
  if (!Number.isFinite(coordinate)) return null;
  const isLatitude = coordinate >= 1.2 && coordinate <= 1.6;
  const isLongitude = coordinate >= 103.4 && coordinate <= 104.1;
  if (!isLatitude && !isLongitude) return null;
  return Math.round(coordinate * 10_000) / 10_000;
}

function parseTimestamp(value: unknown) {
  if (typeof value !== "string") return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

function parseApproachId(value: unknown) {
  return Object.values(woodlandsRoutePlans)
    .flatMap((plan) => plan.approaches)
    .some((approach) => approach.id === value)
    ? value as ApproachId
    : null;
}

function routeCacheKey(latitude: number, longitude: number, direction: Direction) {
  return `${direction}:${latitude.toFixed(3)},${longitude.toFixed(3)}`;
}

function authConfigured(env: Env) {
  return Boolean(env.GOOGLE_CLIENT_ID);
}

function authRequired(env: Env) {
  return authConfigured(env) && env.AUTH_REQUIRED === "true";
}

function unauthorized(env: Env, message = "Sign in with Google to continue.") {
  return json(env, {
    error: "unauthorized",
    message,
  }, { status: 401 });
}

function base64UrlToBytes(value: string) {
  const normalized = value.replaceAll("-", "+").replaceAll("_", "/");
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function decodeJwtPart<T>(value: string) {
  return JSON.parse(new TextDecoder().decode(base64UrlToBytes(value))) as T;
}

async function loadGoogleKeys() {
  const now = Date.now();
  if (googleKeysCache && googleKeysCache.expiresAt > now + 60_000) return googleKeysCache.keys;

  const response = await fetch(GOOGLE_JWKS_URL, {
    headers: { Accept: "application/json" },
    cf: { cacheTtl: 3600, cacheEverything: true },
  });
  if (!response.ok) throw new Error(`Google certs returned ${response.status}`);
  const payload = await response.json() as { keys?: JsonWebKey[] };
  const cacheControl = response.headers.get("Cache-Control") ?? "";
  const maxAge = Number(cacheControl.match(/max-age=(\d+)/)?.[1] ?? 3600);
  googleKeysCache = {
    keys: payload.keys ?? [],
    expiresAt: now + Math.max(300, maxAge) * 1000,
  };
  return googleKeysCache.keys;
}

function allowedList(value?: string) {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

function assertAllowedUser(payload: GoogleTokenPayload, env: Env) {
  const email = payload.email?.toLowerCase() ?? "";
  const domain = email.includes("@") ? email.split("@").pop() ?? "" : "";
  const allowedEmails = allowedList(env.ALLOWED_EMAILS);
  const allowedDomains = allowedList(env.ALLOWED_DOMAINS);

  if (allowedEmails.length && !allowedEmails.includes(email)) {
    throw new Error("Email is not on the allowlist");
  }
  if (allowedDomains.length && !allowedDomains.includes(domain)) {
    throw new Error("Email domain is not on the allowlist");
  }
}

async function verifyGoogleIdToken(credential: string, env: Env): Promise<AuthUser> {
  if (!env.GOOGLE_CLIENT_ID) throw new Error("GOOGLE_CLIENT_ID is not configured");

  const parts = credential.split(".");
  if (parts.length !== 3) throw new Error("Malformed Google credential");
  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  const header = decodeJwtPart<GoogleTokenHeader>(encodedHeader);
  const payload = decodeJwtPart<GoogleTokenPayload>(encodedPayload);
  if (header.alg !== "RS256" || !header.kid) throw new Error("Unsupported Google token");

  const keys = await loadGoogleKeys();
  const key = keys.find((candidate) => candidate.kid === header.kid);
  if (!key) throw new Error("Google signing key not found");
  const cryptoKey = await crypto.subtle.importKey(
    "jwk",
    key,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const validSignature = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    base64UrlToBytes(encodedSignature),
    new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`),
  );
  if (!validSignature) throw new Error("Invalid Google token signature");
  if (payload.aud !== env.GOOGLE_CLIENT_ID) throw new Error("Google token audience mismatch");
  if (payload.iss !== "accounts.google.com" && payload.iss !== "https://accounts.google.com") {
    throw new Error("Google token issuer mismatch");
  }
  if (!payload.exp || payload.exp * 1000 <= Date.now()) throw new Error("Google token expired");
  if (!payload.sub || !payload.email) throw new Error("Google token missing identity claims");
  if (payload.email_verified !== true && payload.email_verified !== "true") {
    throw new Error("Google email is not verified");
  }
  assertAllowedUser(payload, env);

  return {
    sub: payload.sub,
    email: payload.email,
    name: payload.name ?? null,
    picture: payload.picture ?? null,
    hostedDomain: payload.hd ?? null,
  };
}

async function ensureAuthTables(sql: ReturnType<typeof neon>) {
  authTablesReady ??= (async () => {
    await sql`
      create table if not exists auth_users (
        google_sub text primary key,
        email text not null,
        name text,
        picture text,
        hosted_domain text,
        first_seen_at timestamptz not null default now(),
        last_seen_at timestamptz not null default now(),
        login_count integer not null default 0
      )
    `;
    await sql`
      create table if not exists auth_events (
        id bigserial primary key,
        event_at timestamptz not null default now(),
        google_sub text not null,
        email text not null,
        event_name text not null,
        path text,
        user_agent text
      )
    `;
    await sql`
      create table if not exists app_sessions (
        token_hash text primary key,
        google_sub text not null,
        email text not null,
        name text,
        picture text,
        hosted_domain text,
        expires_at timestamptz not null,
        created_at timestamptz not null default now(),
        last_used_at timestamptz not null default now()
      )
    `;
    await sql`
      create index if not exists app_sessions_expiry_idx
        on app_sessions (expires_at)
    `;
  })();
  return authTablesReady;
}

async function ensureApproachTripTable(sql: ReturnType<typeof neon>) {
  if (!approachTripTableReady) {
    approachTripTableReady = (async () => {
      await sql`
        create table if not exists approach_trip_reports (
          id bigserial primary key,
          reported_at timestamptz not null,
          direction text not null,
          checkpoint text not null,
          approach_id text not null,
          started_at timestamptz not null,
          cleared_at timestamptz not null,
          estimated_minutes integer not null,
          actual_wait_minutes integer not null,
          join_latitude numeric(8,4),
          join_longitude numeric(8,4),
          clear_latitude numeric(8,4),
          clear_longitude numeric(8,4),
          location_accuracy_meters integer,
          created_at timestamptz not null default now()
        )
      `;
      await sql`
        create index if not exists approach_trip_reports_lookup_idx
          on approach_trip_reports (direction, checkpoint, approach_id, reported_at desc)
      `;
    })();
  }
  return approachTripTableReady;
}

async function ensureCheckpointCaptureTable(sql: ReturnType<typeof neon>) {
  if (!checkpointCaptureTableReady) {
    checkpointCaptureTableReady = (async () => {
      await sql`
        create table if not exists checkpoint_app_captures (
          id bigserial primary key,
          captured_at timestamptz not null,
          source text not null,
          readings jsonb not null,
          raw_ocr text,
          created_at timestamptz not null default now()
        )
      `;
      await sql`
        create index if not exists checkpoint_app_captures_captured_idx
          on checkpoint_app_captures (captured_at desc)
      `;
    })();
  }
  return checkpointCaptureTableReady;
}

function isMonitorRequest(request: Request, env: Env) {
  const headerKey = request.headers.get("X-Monitor-Key");
  const bearer = request.headers.get("Authorization")?.replace(/^Bearer\s+/i, "");
  const queryKey = new URL(request.url).searchParams.get("monitorKey");
  const key = headerKey || bearer || queryKey;
  return Boolean(env.MONITOR_API_KEY && key && key === env.MONITOR_API_KEY);
}

function normalizeCaptureRange(value: unknown): [number, number] | null {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const [low, high] = value.map(Number);
  return Number.isFinite(low) && Number.isFinite(high) && low > 0 && high >= low && high <= 240
    ? [Math.round(low), Math.round(high)]
    : null;
}

function normalizeCheckpointCaptureReadings(value: unknown): CheckpointCaptureReadings {
  const source = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const checkpoint = (name: "woodlands" | "tuas") => {
    const directions = source[name] && typeof source[name] === "object"
      ? source[name] as Record<string, unknown>
      : {};
    return {
      towardsJb: normalizeCaptureRange(directions.towardsJb),
      towardsSg: normalizeCaptureRange(directions.towardsSg),
    };
  };
  return { woodlands: checkpoint("woodlands"), tuas: checkpoint("tuas") };
}

function hasCheckpointCaptureReading(readings: CheckpointCaptureReadings) {
  return Object.values(readings).some((directions) => Object.values(directions).some(Boolean));
}

async function handleCheckpointCapture(request: Request, env: Env) {
  if (!isMonitorRequest(request, env)) return unauthorized(env);
  try {
    const body = await request.json() as { capturedAt?: unknown; source?: unknown; readings?: unknown; rawOcr?: unknown };
    const capturedAt = typeof body.capturedAt === "string" ? new Date(body.capturedAt) : new Date();
    const readings = normalizeCheckpointCaptureReadings(body.readings);
    if (Number.isNaN(capturedAt.getTime()) || !hasCheckpointCaptureReading(readings)) {
      return json(env, { error: "invalid_checkpoint_capture" }, { status: 400 });
    }
    const rawOcr = typeof body.rawOcr === "string" ? body.rawOcr.slice(0, 12000) : null;
    const source = body.source === "android-emulator" ? body.source : "mi6-macrodroid";
    const sql = neon(env.DATABASE_URL);
    await ensureCheckpointCaptureTable(sql);
    await sql`
      insert into checkpoint_app_captures (captured_at, source, readings, raw_ocr)
      values (${capturedAt.toISOString()}, ${source}, ${JSON.stringify(readings)}::jsonb, ${rawOcr})
    `;
    return json(env, { ok: true, capturedAt: capturedAt.toISOString(), readings });
  } catch {
    return json(env, { error: "checkpoint_capture_unavailable" }, { status: 503 });
  }
}

async function handleCheckpointCaptures(request: Request, env: Env) {
  if (!isMonitorRequest(request, env)) return unauthorized(env);
  try {
    const hours = Math.min(48, Math.max(1, Number(new URL(request.url).searchParams.get("hours") ?? 24)));
    const sql = neon(env.DATABASE_URL);
    await ensureCheckpointCaptureTable(sql);
    const since = new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
    const rows = await sql`
      select captured_at, source, readings
      from checkpoint_app_captures
      where captured_at >= ${since}
      order by captured_at asc
    `;
    return json(env, { captures: rows });
  } catch (error) {
    return json(env, {
      error: "checkpoint_capture_unavailable",
      message: error instanceof Error ? error.message : "checkpoint query failed",
    }, { status: 503 });
  }
}

async function latestWoodlandsCalibrationRange(
  sql: ReturnType<typeof neon>,
  direction: Direction,
): Promise<{ capturedAt: string; range: [number, number] } | null> {
  try {
    await ensureCheckpointCaptureTable(sql);
    const since = new Date(Date.now() - crossingCalibration.freshCaptureMinutes * 60_000).toISOString();
    const rows = await sql`
      select captured_at, readings
      from checkpoint_app_captures
      where captured_at >= ${since}
      order by captured_at desc
      limit 20
    `;
    const captureKey = crossingCalibration.directions[direction].captureKey;
    for (const row of rows) {
      const readings = normalizeCheckpointCaptureReadings(row.readings);
      const range = readings.woodlands[captureKey];
      if (!range) continue;
      return { capturedAt: new Date(row.captured_at).toISOString(), range };
    }
  } catch {
    // Keep calibrated route times available with the documented fallback bias.
  }
  return null;
}

async function calibrateApproachRoutes(
  routes: ApproachRouteOption[],
  direction: Direction,
  sql: ReturnType<typeof neon>,
) {
  const settings = crossingCalibration.directions[direction];
  const capture = await latestWoodlandsCalibrationRange(sql, direction);
  const checkpointMidpoint = capture ? (capture.range[0] + capture.range[1]) / 2 : null;
  const sourceMinutes = routes.map((route) => route.crossingMinutes);
  const meanSource = sourceMinutes.reduce((sum, value) => sum + value, 0) / Math.max(1, sourceMinutes.length);
  const observedBiasMinutes = checkpointMidpoint == null ? null : checkpointMidpoint - (
    settings.intercept + settings.slope * meanSource
  );
  let state = createShadowBiasState();
  if (capture && checkpointMidpoint != null) {
    const capturedAt = new Date(capture.capturedAt).getTime();
    state = learnShadowBias(state, meanSource, checkpointMidpoint, direction, capturedAt, 0);
  }
  const effectiveBiasMinutes = shadowEffectiveBias(state, Date.now());
  const calibratedRoutes = routes.map((route) => {
    const crossingMinutes = shadowMinutesForSource(route.crossingMinutes, direction, effectiveBiasMinutes);
    return {
      ...route,
      crossingMinutes,
      totalMinutes: (route.preApproachMinutes ?? 0) + crossingMinutes,
    };
  });
  const calibration: CrossingCalibration = {
    version: crossingCalibration.version,
    source: capture ? "fresh-checkpoint" : "fallback-bias",
    capturedAt: capture?.capturedAt ?? null,
    intercept: settings.intercept,
    slope: settings.slope,
    alpha: settings.alpha,
    fallbackBiasMinutes: settings.fallbackBiasMinutes,
    observedBiasMinutes: observedBiasMinutes == null ? null : Math.round(observedBiasMinutes * 10) / 10,
    effectiveBiasMinutes: Math.round(effectiveBiasMinutes * 10) / 10,
    displayOffsetMinutes: crossingCalibration.displayOffsetMinutes,
    minimumMinutes: crossingCalibration.minimumMinutes,
    maximumMinutes: crossingCalibration.maximumMinutes,
  };
  return { routes: calibratedRoutes, calibration };
}

async function recordAuthEvent(
  sql: ReturnType<typeof neon>,
  user: AuthUser,
  eventName: string,
  request: Request,
) {
  try {
    await ensureAuthTables(sql);
    await sql`
      insert into auth_users (
        google_sub,
        email,
        name,
        picture,
        hosted_domain,
        first_seen_at,
        last_seen_at,
        login_count
      )
      values (
        ${user.sub},
        ${user.email},
        ${user.name},
        ${user.picture},
        ${user.hostedDomain},
        now(),
        now(),
        ${eventName === "login" ? 1 : 0}
      )
      on conflict (google_sub) do update set
        email = excluded.email,
        name = excluded.name,
        picture = excluded.picture,
        hosted_domain = excluded.hosted_domain,
        last_seen_at = now(),
        login_count = auth_users.login_count + ${eventName === "login" ? 1 : 0}
    `;
    const url = new URL(request.url);
    await sql`
      insert into auth_events (
        google_sub,
        email,
        event_name,
        path,
        user_agent
      )
      values (
        ${user.sub},
        ${user.email},
        ${eventName},
        ${url.pathname}${url.search},
        ${request.headers.get("User-Agent") ?? ""}
      )
    `;
  } catch {
    // Adoption tracking must not break the live traffic experience.
  }
}

function createSessionToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return `cb_${Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("")}`;
}

async function hashSessionToken(token: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
}

async function createAppSession(sql: ReturnType<typeof neon>, user: AuthUser): Promise<AppSession> {
  await ensureAuthTables(sql);
  const token = createSessionToken();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  await sql`
    insert into app_sessions (
      token_hash,
      google_sub,
      email,
      name,
      picture,
      hosted_domain,
      expires_at
    )
    values (
      ${await hashSessionToken(token)},
      ${user.sub},
      ${user.email},
      ${user.name},
      ${user.picture},
      ${user.hostedDomain},
      ${expiresAt}
    )
  `;
  return { token, expiresAt };
}

async function authenticateAppSession(token: string, sql: ReturnType<typeof neon>): Promise<AuthUser | null> {
  await ensureAuthTables(sql);
  const rows = await sql`
    select google_sub, email, name, picture, hosted_domain
    from app_sessions
    where token_hash = ${await hashSessionToken(token)}
      and expires_at > now()
    limit 1
  ` as Array<{ google_sub: string; email: string; name: string | null; picture: string | null; hosted_domain: string | null }>;
  const session = rows[0];
  if (!session) return null;
  await sql`
    update app_sessions
    set last_used_at = now()
    where token_hash = ${await hashSessionToken(token)}
  `;
  return {
    sub: session.google_sub,
    email: session.email,
    name: session.name,
    picture: session.picture,
    hostedDomain: session.hosted_domain,
  };
}

async function authenticateRequest(request: Request, env: Env): Promise<AuthUser | Response | null> {
  if (!authConfigured(env)) return null;
  const monitorKey = request.headers.get("X-Monitor-Key");
  if (env.MONITOR_API_KEY && monitorKey && monitorKey === env.MONITOR_API_KEY) return null;
  const authorization = request.headers.get("Authorization") ?? "";
  const token = authorization.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) return authRequired(env) ? unauthorized(env) : null;
  try {
    if (token.startsWith("cb_")) {
      const user = await authenticateAppSession(token, neon(env.DATABASE_URL));
      if (user) return user;
      throw new Error("App session expired");
    }
    return await verifyGoogleIdToken(token, env);
  } catch {
    return authRequired(env)
      ? unauthorized(env, "Your session expired. Please sign in again.")
      : null;
  }
}

function accuracy(rows: TrafficObservationRow[]) {
  const ordered = [...rows].reverse();
  const errors: number[] = [];
  for (const row of ordered) {
    if (row.forecast_30_minutes == null) continue;
    const target = new Date(row.observed_at).getTime() + 30 * 60000;
    const later = ordered.find((candidate) => {
      const difference = Math.abs(new Date(candidate.observed_at).getTime() - target);
      return difference <= 18 * 60000;
    });
    if (later) errors.push(Math.abs(row.forecast_30_minutes - later.estimated_wait_minutes));
  }
  return {
    sampleSize: errors.length,
    meanAbsoluteErrorMinutes: errors.length
      ? Math.round(errors.reduce((sum, value) => sum + value, 0) / errors.length)
      : null,
    label: errors.length >= 12 ? "Rolling 30-minute backtest" : "Collecting baseline samples",
  };
}

function travelerSummary(rows: TravelerReportRow[]) {
  const withEstimate = rows.filter((row) => row.estimated_wait_minutes != null);
  const averageActualWaitMinutes = rows.length
    ? Math.round(rows.reduce((sum, row) => sum + row.actual_wait_minutes, 0) / rows.length)
    : null;
  const meanAbsoluteErrorMinutes = withEstimate.length
    ? Math.round(withEstimate.reduce((sum, row) => (
        sum + Math.abs(row.actual_wait_minutes - (row.estimated_wait_minutes ?? row.actual_wait_minutes))
      ), 0) / withEstimate.length)
    : null;

  return {
    count24h: rows.length,
    averageActualWaitMinutes,
    meanAbsoluteErrorMinutes,
    label: rows.length
      ? "Traveler reports in the last 24 hours"
      : "Awaiting traveler reports",
  };
}

function uncertaintyBand(rows: TrafficObservationRow[], reports: TravelerReportRow[]) {
  const backtest = accuracy(rows);
  const traveler = travelerSummary(reports);
  const sampleSize = backtest.sampleSize + traveler.count24h;
  const candidateErrors = [
    backtest.meanAbsoluteErrorMinutes,
    traveler.meanAbsoluteErrorMinutes,
  ].filter((value): value is number => value != null);
  const minutes = candidateErrors.length
    ? Math.max(6, Math.round(candidateErrors.reduce((sum, value) => sum + value, 0) / candidateErrors.length))
    : 12;

  return {
    minutes,
    sampleSize,
    label: sampleSize >= 24
      ? `±${minutes} min band from recent backtests and traveler reports`
      : `±${minutes} min provisional band · collecting 7-day data`,
    isSevenDayReady: sampleSize >= 24,
  };
}

async function loadHistory(
  sql: ReturnType<typeof neon>,
  direction: Direction,
  checkpoint: Checkpoint,
  since: string,
) {
  try {
    return await sql`
      select observed_at, estimated_wait_minutes, forecast_30_minutes
      from traffic_observations
      where direction = ${direction}
        and checkpoint = ${checkpoint}
        and observed_at >= ${since}
      order by observed_at desc
      limit 160
    ` as TrafficObservationRow[];
  } catch {
    return [];
  }
}

async function loadTravelerReports(
  sql: ReturnType<typeof neon>,
  direction: Direction,
  checkpoint: Checkpoint,
  since: string,
) {
  try {
    return await sql`
      select actual_wait_minutes, estimated_wait_minutes
      from traveler_reports
      where direction = ${direction}
        and checkpoint = ${checkpoint}
        and reported_at >= ${since}
      order by reported_at desc
      limit 80
    ` as TravelerReportRow[];
  } catch {
    return [];
  }
}

async function saveObservation(
  sql: ReturnType<typeof neon>,
  values: {
    observedAt: string;
    direction: Direction;
    checkpoint: Checkpoint;
    sourceUpdatedAt: string;
    cameraId: string;
    imageUrl: string;
    estimatedWaitMinutes: number;
    forecast30Minutes: number | null;
    method: string;
  },
) {
  try {
    await sql`
      insert into traffic_observations (
        observed_at,
        direction,
        checkpoint,
        source_updated_at,
        camera_id,
        image_url,
        estimated_wait_minutes,
        forecast_30_minutes,
        method
      )
      values (
        ${values.observedAt},
        ${values.direction},
        ${values.checkpoint},
        ${values.sourceUpdatedAt},
        ${values.cameraId},
        ${values.imageUrl},
        ${values.estimatedWaitMinutes},
        ${values.forecast30Minutes},
        ${values.method}
      )
      on conflict (direction, checkpoint, source_updated_at) do nothing
    `;
  } catch {
    // The live response remains useful if storage is temporarily unavailable.
  }
}

async function handleTraffic(request: Request, env: Env, _user: AuthUser | null = null) {
  const url = new URL(request.url);
  const direction = parseDirection(url.searchParams.get("direction"));
  const now = new Date();

  try {
    const sourceResponse = await fetch(SOURCE_URL, {
      headers: { Accept: "application/json" },
      cf: { cacheTtl: 90, cacheEverything: true },
    });
    if (!sourceResponse.ok) throw new Error(`Official feed returned ${sourceResponse.status}`);
    const sourcePayload = await sourceResponse.json() as {
      items?: Array<{
        timestamp: string;
        cameras: CameraPayload[];
      }>;
      api_info?: { status?: string };
    };
    const item = sourcePayload.items?.[0];
    if (!item?.cameras?.length) throw new Error("Official feed returned no cameras");

    const cameras = {
      Woodlands: cameraFor("Woodlands", item.cameras),
      Tuas: cameraFor("Tuas", item.cameras),
    };
    const relatedCameras = {
      Woodlands: relatedCamerasFor("Woodlands", item.cameras),
      Tuas: relatedCamerasFor("Tuas", item.cameras),
    };
    const recommendation = createRecommendation(direction, now, cameras);

    const historyEntries = checkpoints.map((checkpoint) => {
      const forecast = buildForecast(checkpoint, direction, now, cameras[checkpoint]);
      const wait = estimateWait(checkpoint, direction, now, cameras[checkpoint]);
      return [checkpoint, { rows: [] as TrafficObservationRow[], reports: [] as TravelerReportRow[], forecast, wait }] as const;
    });
    const history = Object.fromEntries(historyEntries) as Record<
      Checkpoint,
      {
        rows: TrafficObservationRow[];
        reports: TravelerReportRow[];
        forecast: ForecastPoint[];
        wait: number;
      }
    >;

    const checkpointPayload = Object.fromEntries(
      checkpoints.map((checkpoint) => {
        const details = history[checkpoint];
        const next = details.forecast[1]?.predicted ?? details.wait;
        const band = uncertaintyBand(details.rows, details.reports);
        return [checkpoint, {
          cameraId: cameras[checkpoint].cameraId,
          imageUrl: cameras[checkpoint].imageUrl,
          cameraUpdatedAt: cameras[checkpoint].updatedAt,
          cameras: relatedCameras[checkpoint],
          crossingRange: [Math.max(15, details.wait - 7), details.wait + 9],
          waitMinutes: details.wait,
          driveMinutes: driveTime(direction, checkpoint),
          condition: condition(details.wait),
          trend: trend(details.wait, next),
          accuracy: accuracy(details.rows),
          uncertainty: band,
          travelerReports: travelerSummary(details.reports),
          history: details.rows
            .slice(0, 8)
            .reverse()
            .map((row) => ({
              timestamp: row.observed_at,
              observed: row.estimated_wait_minutes,
            })),
        }];
      }),
    );

    return json(env, {
      generatedAt: now.toISOString(),
      direction,
      source: {
        name: "LTA Traffic Images via data.gov.sg",
        status: sourcePayload.api_info?.status === "healthy" ? "live" : "available",
        officialUpdatedAt: item.timestamp,
        updateFrequency: "1-5 minutes",
      },
      model: {
        name: "Historical baseline v2",
        status: "early",
        description: "Live official camera freshness combined with time-of-week checkpoint patterns.",
      },
      recommendation: {
        action: recommendation.action,
        depart: recommendation.depart,
        departAt: recommendation.departAt,
        route: recommendation.route,
        totalMinutes: recommendation.totalMinutes,
        totalRange: recommendation.totalRange,
        clearAt: recommendation.clearAt,
        clearTime: recommendation.clearTime,
        clearDestination: recommendation.clearDestination,
        savingMinutes: recommendation.savingMinutes,
        reason: recommendation.reason,
        confidenceLabel: recommendation.confidenceLabel,
      },
      checkpoints: checkpointPayload,
      forecasts: Object.fromEntries(
        checkpoints.map((checkpoint) => {
          const band = uncertaintyBand(history[checkpoint].rows, history[checkpoint].reports);
          return [checkpoint, recommendation.forecasts[checkpoint].map((point) => ({
            ...point,
            uncertaintyMinutes: band.minutes,
          }))];
        }),
      ),
    }, {
      headers: { "Cache-Control": "public, max-age=60, s-maxage=90" },
    });
  } catch (error) {
    return json(env, {
      error: "official_feed_unavailable",
      message: error instanceof Error ? error.message : "Unable to read official traffic feed",
      generatedAt: now.toISOString(),
    }, { status: 503 });
  }
}

async function handleReport(request: Request, env: Env, user: AuthUser | null = null) {
  try {
    const body = await request.json() as Record<string, unknown>;
    const direction = parseReportDirection(body.direction);
    const checkpoint = parseCheckpoint(body.checkpoint);
    const actualWaitMinutes = parseMinutes(body.actualWaitMinutes);
    const estimatedWaitMinutes = body.estimatedWaitMinutes == null
      ? null
      : parseMinutes(body.estimatedWaitMinutes);
    const sourceUpdatedAt = typeof body.sourceUpdatedAt === "string"
      ? body.sourceUpdatedAt
      : null;

    if (!direction || !checkpoint || actualWaitMinutes == null) {
      return json(env, {
        error: "invalid_report",
        message: "Choose a checkpoint and an actual crossing time between 5 and 240 minutes.",
      }, { status: 400 });
    }

    const sql = neon(env.DATABASE_URL);
    if (user) await recordAuthEvent(sql, user, "report", request);
    await sql`
      insert into traveler_reports (
        reported_at,
        direction,
        checkpoint,
        actual_wait_minutes,
        estimated_wait_minutes,
        source_updated_at
      )
      values (
        ${new Date().toISOString()},
        ${direction},
        ${checkpoint},
        ${actualWaitMinutes},
        ${estimatedWaitMinutes},
        ${sourceUpdatedAt}
      )
    `;

    return json(env, {
      ok: true,
      message: "Thanks. This crossing will be used to calibrate future estimates.",
    });
  } catch {
    return json(env, {
      error: "report_unavailable",
      message: "Unable to save the crossing report right now.",
    }, { status: 503 });
  }
}

type Provider = "tomtom" | "mapbox";

function sgtHourNow() {
  return new Date(Date.now() + 8 * 3_600_000).getUTCHours();
}

// Map a provider's raw crossing minutes to the Google-equivalent value the
// calibration was built on (fitted per approach and SGT hour band).
function mapToGoogleMinutes(provider: Provider, approachId: string, rawMinutes: number) {
  const bands = ROUTE_MAPPING[provider][approachId];
  if (!bands) return rawMinutes;
  const [slope, intercept] = bands[hourBand(sgtHourNow())];
  return Math.max(1, Math.round(slope * rawMinutes + intercept));
}

async function fetchProviderRoute(
  provider: Provider,
  points: Coordinate[],
  env: Env,
): Promise<{ total: number; legs: number[] }> {
  if (provider === "tomtom") {
    const path = points.map((p) => `${p.latitude},${p.longitude}`).join(":");
    const url = `https://api.tomtom.com/routing/1/calculateRoute/${path}/json?traffic=true&travelMode=car&routeType=fastest&key=${encodeURIComponent(env.TOMTOM_API_KEY!)}`;
    const response = await fetch(url);
    if (!response.ok) throw new Error(`TomTom routing returned ${response.status}`);
    const route = (await response.json() as {
      routes?: Array<{ summary?: { travelTimeInSeconds?: number }; legs?: Array<{ summary?: { travelTimeInSeconds?: number } }> }>;
    }).routes?.[0];
    const total = route?.summary?.travelTimeInSeconds;
    if (typeof total !== "number") throw new Error("TomTom response did not include a travel time");
    return { total: total / 60, legs: (route?.legs ?? []).map((leg) => (leg.summary?.travelTimeInSeconds ?? NaN) / 60) };
  }
  const coords = points.map((p) => `${p.longitude},${p.latitude}`).join(";");
  const url = `https://api.mapbox.com/directions/v5/mapbox/driving-traffic/${coords}?overview=false&access_token=${encodeURIComponent(env.MAPBOX_TOKEN!)}`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Mapbox directions returned ${response.status}`);
  const route = (await response.json() as {
    routes?: Array<{ duration?: number; legs?: Array<{ duration?: number }> }>;
  }).routes?.[0];
  if (typeof route?.duration !== "number") throw new Error("Mapbox response did not include a duration");
  return { total: route.duration / 60, legs: (route.legs ?? []).map((leg) => (leg.duration ?? NaN) / 60) };
}

// TomTom is primary; Mapbox is used only when TomTom fails or has no key.
async function computeApproachRoute(
  origin: Coordinate,
  approach: ApproachAnchor,
  clearance: Coordinate,
  env: Env,
  includePreApproach: boolean,
): Promise<ApproachRouteOption> {
  const anchor = { latitude: approach.latitude, longitude: approach.longitude };
  const points = includePreApproach ? [origin, anchor, clearance] : [anchor, clearance];
  const providers: Provider[] = [];
  if (env.TOMTOM_API_KEY) providers.push("tomtom");
  if (env.MAPBOX_TOKEN) providers.push("mapbox");
  let lastError: unknown = new Error("No routing provider is configured");
  for (const provider of providers) {
    try {
      const raw = await fetchProviderRoute(provider, points, env);
      const crossingRaw = includePreApproach ? raw.legs[1] : raw.total;
      const preApproachRaw = includePreApproach ? raw.legs[0] : null;
      if (!Number.isFinite(crossingRaw) || (includePreApproach && !Number.isFinite(preApproachRaw))) {
        throw new Error(`${provider} response did not include the required leg durations`);
      }
      const crossingMinutes = mapToGoogleMinutes(provider, approach.id, crossingRaw);
      const preApproachMinutes = includePreApproach ? Math.round(preApproachRaw as number) : null;
      const totalMinutes = crossingMinutes + (preApproachMinutes ?? 0);
      return { id: approach.id, preApproachMinutes, crossingMinutes, totalMinutes };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Live route times are unavailable");
}

async function handleApproachOptions(request: Request, env: Env, user: AuthUser | null = null) {
  if (!env.TOMTOM_API_KEY && !env.MAPBOX_TOKEN) {
    return json(env, {
      error: "routing_not_configured",
      message: "Live location routing is not configured yet.",
    }, { status: 503 });
  }

  try {
    const body = await request.json() as { latitude?: unknown; longitude?: unknown; direction?: unknown; includePreApproach?: unknown };
    const latitude = parseCoordinate(body.latitude);
    const longitude = parseCoordinate(body.longitude);
    const direction = parseReportDirection(body.direction);
    const includePreApproach = body.includePreApproach !== false;
    if (latitude == null || longitude == null || latitude > 2 || longitude < 100 || !direction) {
      return json(env, {
        error: "invalid_location",
        message: "A valid current location and travel direction are required.",
      }, { status: 400 });
    }

    const key = `${routeCacheKey(latitude, longitude, direction)}:${includePreApproach ? "journey" : "crossing"}`;
    const cached = approachRouteCache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      return json(env, { generatedAt: new Date().toISOString(), cached: true, crossingOnly: !includePreApproach, routes: cached.routes, calibration: cached.calibration });
    }

    const plan = woodlandsRoutePlans[direction];
    const rawRoutes = await Promise.all(plan.approaches.map((approach) => (
      computeApproachRoute({ latitude, longitude }, approach, plan.clearance, env, includePreApproach)
    )));
    const { routes, calibration } = await calibrateApproachRoutes(rawRoutes, direction, neon(env.DATABASE_URL));
    approachRouteCache.set(key, { expiresAt: Date.now() + 90_000, routes, calibration });
    if (user) await recordAuthEvent(neon(env.DATABASE_URL), user, "approach-options", request);
    return json(env, { generatedAt: new Date().toISOString(), cached: false, crossingOnly: !includePreApproach, routes, calibration });
  } catch (error) {
    return json(env, {
      error: "approach_options_unavailable",
      message: error instanceof Error ? error.message : "Live total journey times are unavailable right now.",
    }, { status: 503 });
  }
}

async function handleApproachReport(request: Request, env: Env, user: AuthUser | null = null) {
  try {
    const body = await request.json() as Record<string, unknown>;
    const direction = parseReportDirection(body.direction);
    const checkpoint = parseCheckpoint(body.checkpoint);
    const approachId = parseApproachId(body.approachId);
    const startedAt = parseTimestamp(body.startedAt);
    const clearedAt = parseTimestamp(body.clearedAt);
    const estimatedMinutes = parseTripMinutes(body.estimatedMinutes);
    const actualWaitMinutes = parseTripMinutes(body.actualWaitMinutes);
    const joinLatitude = parseCoordinate(body.joinLatitude);
    const joinLongitude = parseCoordinate(body.joinLongitude);
    const clearLatitude = body.clearLatitude == null ? null : parseCoordinate(body.clearLatitude);
    const clearLongitude = body.clearLongitude == null ? null : parseCoordinate(body.clearLongitude);
    const accuracyMeters = body.locationAccuracyMeters == null ? null : Math.round(Number(body.locationAccuracyMeters));
    const durationMinutes = startedAt && clearedAt
      ? Math.max(1, Math.round((clearedAt.getTime() - startedAt.getTime()) / 60_000))
      : null;
    const hasValidApproach = direction != null
      && approachId != null
      && woodlandsRoutePlans[direction].approaches.some((approach) => approach.id === approachId);

    if (
      !hasValidApproach
      || checkpoint !== "Woodlands"
      || !startedAt
      || !clearedAt
      || estimatedMinutes == null
      || actualWaitMinutes == null
      || durationMinutes == null
      || durationMinutes < 1
      || durationMinutes > 480
      || Math.abs(durationMinutes - actualWaitMinutes) > 1
      || joinLatitude == null
      || joinLongitude == null
      || (body.clearLatitude != null && clearLatitude == null)
      || (body.clearLongitude != null && clearLongitude == null)
      || (accuracyMeters != null && (!Number.isFinite(accuracyMeters) || accuracyMeters < 0 || accuracyMeters > 2_000))
    ) {
      return json(env, {
        error: "invalid_approach_report",
        message: "Record a 1–480 minute Woodlands crossing with a valid approach and start point.",
      }, { status: 400 });
    }

    const sql = neon(env.DATABASE_URL);
    await ensureApproachTripTable(sql);
    if (user) await recordAuthEvent(sql, user, "approach-report", request);
    await sql`
      insert into approach_trip_reports (
        reported_at,
        direction,
        checkpoint,
        approach_id,
        started_at,
        cleared_at,
        estimated_minutes,
        actual_wait_minutes,
        join_latitude,
        join_longitude,
        clear_latitude,
        clear_longitude,
        location_accuracy_meters
      )
      values (
        ${new Date().toISOString()},
        ${direction},
        ${checkpoint},
        ${approachId},
        ${startedAt.toISOString()},
        ${clearedAt.toISOString()},
        ${estimatedMinutes},
        ${actualWaitMinutes},
        ${joinLatitude},
        ${joinLongitude},
        ${clearLatitude},
        ${clearLongitude},
        ${accuracyMeters}
      )
    `;

    const alert = await sendApproachTripTelegram(env, {
      direction,
      approachId,
      startedAt,
      clearedAt,
      estimatedMinutes,
      actualWaitMinutes,
    });

    return json(env, {
      ok: true,
      message: "Crossing recorded for approach calibration.",
      telegramSent: alert,
    });
  } catch {
    return json(env, {
      error: "approach_report_unavailable",
      message: "Unable to save this approach report right now.",
    }, { status: 503 });
  }
}

const approachLabels: Record<ApproachId, string> = {
  "woodlands-bke-right": "BKE (right) -> Flyover",
  "woodlands-bke-left": "BKE (left) -> Junction",
  "woodlands-road-left": "Woodlands Road",
  "woodlands-jln-lingkaran-dalam": "Jln Lingkaran Dalam (South)",
  "woodlands-ah2": "AH2",
  "woodlands-bukit-chagar": "Bukit Chagar",
  "woodlands-jb-city-square": "Jln Lingkaran Dalam (North)",
};

function singaporeTime(timestamp: Date) {
  return new Intl.DateTimeFormat("en-SG", {
    timeZone: "Asia/Singapore",
    hour: "numeric",
    minute: "2-digit",
    hour12: false,
  }).format(timestamp);
}

async function sendApproachTripTelegram(
  env: Env,
  report: { direction: Direction; approachId: ApproachId; startedAt: Date; clearedAt: Date; estimatedMinutes: number; actualWaitMinutes: number },
) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return false;
  const direction = report.direction === "sg-my" ? "Singapore -> JB" : "JB -> Singapore";
  const variance = report.actualWaitMinutes - report.estimatedMinutes;
  const varianceText = `${variance >= 0 ? "+" : ""}${variance} min vs estimate`;
  const text = [
    "Crossing test recorded",
    `Woodlands | ${direction}`,
    approachLabels[report.approachId],
    `Actual ${report.actualWaitMinutes} min | Estimated ${report.estimatedMinutes} min (${varianceText})`,
    `Joined ${singaporeTime(report.startedAt)} | Cleared ${singaporeTime(report.clearedAt)} SGT`,
  ].join("\n");

  try {
    const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, disable_web_page_preview: true }),
    });
    return response.ok;
  } catch {
    return false;
  }
}

async function handleApproachTripReports(request: Request, env: Env) {
  if (!isMonitorRequest(request, env)) return unauthorized(env);
  const limit = Math.min(20, Math.max(1, Number(new URL(request.url).searchParams.get("limit") ?? 5)));
  const sql = neon(env.DATABASE_URL);
  await ensureApproachTripTable(sql);
  const reports = await sql`
    select reported_at, direction, checkpoint, approach_id, started_at, cleared_at, estimated_minutes, actual_wait_minutes, location_accuracy_meters
    from approach_trip_reports
    order by reported_at desc
    limit ${limit}
  `;
  return json(env, { reports });
}

async function handleGoogleAuth(request: Request, env: Env) {
  if (!env.GOOGLE_CLIENT_ID) {
    return json(env, {
      error: "google_auth_not_configured",
      message: "GOOGLE_CLIENT_ID is not configured for this Worker.",
    }, { status: 503 });
  }

  try {
    const body = await request.json() as { credential?: unknown };
    const credential = typeof body.credential === "string" ? body.credential : "";
    const user = await verifyGoogleIdToken(credential, env);
    const sql = neon(env.DATABASE_URL);
    await recordAuthEvent(sql, user, "login", request);
    const session = await createAppSession(sql, user);
    return json(env, {
      ok: true,
      user,
      session,
    });
  } catch (error) {
    return json(env, {
      error: "google_auth_failed",
      message: error instanceof Error ? error.message : "Unable to verify Google sign-in.",
    }, { status: 401 });
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(env) });
    }

    if (!env.DATABASE_URL) {
      return json(env, {
        error: "database_not_configured",
        message: "DATABASE_URL is not configured for this Worker.",
      }, { status: 503 });
    }

    if (request.method === "POST" && url.pathname === "/api/auth/google") {
      return handleGoogleAuth(request, env);
    }

    if (request.method === "GET" && url.pathname === "/api/traffic") {
      const user = await authenticateRequest(request, env);
      if (user instanceof Response) return user;
      return handleTraffic(request, env, user);
    }

    if (request.method === "POST" && url.pathname === "/api/reports") {
      const user = await authenticateRequest(request, env);
      if (user instanceof Response) return user;
      return handleReport(request, env, user);
    }

    if (request.method === "POST" && url.pathname === "/api/approach-options") {
      const user = await authenticateRequest(request, env);
      if (user instanceof Response) return user;
      return handleApproachOptions(request, env, user);
    }

    if (request.method === "POST" && url.pathname === "/api/approach-reports") {
      const user = await authenticateRequest(request, env);
      if (user instanceof Response) return user;
      return handleApproachReport(request, env, user);
    }

    if (request.method === "GET" && url.pathname === "/api/approach-reports") {
      return handleApproachTripReports(request, env);
    }

    if (request.method === "POST" && url.pathname === "/api/monitor/checkpoint") {
      return handleCheckpointCapture(request, env);
    }

    if (request.method === "GET" && url.pathname === "/api/monitor/checkpoint") {
      return handleCheckpointCaptures(request, env);
    }

    return json(env, { error: "not_found" }, { status: 404 });
  },

  async scheduled(_event: ScheduledEvent, _env: Env, _ctx: ExecutionContext) {
    return;
  },
};
