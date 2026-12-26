const http = require("http");
const fs = require("fs");
const path = require("path");
const { randomUUID, randomBytes, scryptSync, timingSafeEqual, createHash, createHmac } = require("crypto");
const { Pool } = require("pg");

const PORT = process.env.PORT || 3000;
const MP_API = "https://api.mercadopago.com";
const FRONTEND_URL = (process.env.FRONTEND_URL || "").replace(/\/+$/, "");
const dbPool = process.env.DATABASE_URL ? new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
  ssl: process.env.DATABASE_URL.includes(".render.com") ? { rejectUnauthorized: false } : false
}) : null;

// Esquema inicial idempotente. La falta de DB no detiene el servidor de pagos.
async function initializeDatabase() {
  if (!dbPool) return console.warn("DATABASE_URL no configurada.");
  await dbPool.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id BIGSERIAL PRIMARY KEY, order_number VARCHAR(30) UNIQUE,
      source VARCHAR(20) NOT NULL DEFAULT 'online', external_payment_id VARCHAR(100),
      customer_name VARCHAR(120), customer_phone VARCHAR(30), customer_email VARCHAR(254),
      delivery_address TEXT, locality VARCHAR(80), delivery_method VARCHAR(30),
      total_clp INTEGER NOT NULL DEFAULT 0, payment_status VARCHAR(30) NOT NULL DEFAULT 'pending',
      delivery_status VARCHAR(30) NOT NULL DEFAULT 'pending',
      items_json JSONB NOT NULL DEFAULT '[]'::jsonb, notes TEXT, delivery_fee_clp INTEGER NOT NULL DEFAULT 0, external_reference VARCHAR(100), driver_fee_clp INTEGER NOT NULL DEFAULT 2000, delivery_zone VARCHAR(20) NOT NULL DEFAULT 'normal',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS items_json JSONB NOT NULL DEFAULT '[]'::jsonb;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS notes TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_fee_clp INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS external_reference VARCHAR(100);
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS driver_fee_clp INTEGER NOT NULL DEFAULT 2000;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_zone VARCHAR(20) NOT NULL DEFAULT 'normal';
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_latitude DOUBLE PRECISION;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_longitude DOUBLE PRECISION;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS approval_status VARCHAR(20) NOT NULL DEFAULT 'pending';
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS approval_note TEXT;
    CREATE TABLE IF NOT EXISTS app_users (
      id BIGSERIAL PRIMARY KEY,
      username VARCHAR(80) UNIQUE NOT NULL,
      full_name VARCHAR(120) NOT NULL,
      role VARCHAR(20) NOT NULL DEFAULT 'driver',
      password_salt TEXT,
      password_hash TEXT,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS approved_by BIGINT REFERENCES app_users(id);
    -- Se conserva cualquier rol existente para evitar bloquear la migración de usuarios.
    -- La autorización se controla en la aplicación mediante isSuperAdmin/canManageOrders.
    ALTER TABLE app_users DROP CONSTRAINT IF EXISTS app_users_role_check;
    ALTER TABLE app_users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT TRUE;
    INSERT INTO app_users (username, full_name, role) VALUES
      ('jefa', 'Michelle Ibáñez', 'manager'),
      ('maximo', 'Máximo Palma', 'superadmin'),
      ('claudio', 'Claudio Scheid', 'driver')
    ON CONFLICT (username) DO UPDATE SET full_name = EXCLUDED.full_name;
    UPDATE app_users SET role='superadmin' WHERE username='maximo';
    UPDATE app_users SET role='manager' WHERE username='jefa';
    UPDATE app_users SET role='driver' WHERE username='claudio';
    CREATE TABLE IF NOT EXISTS app_sessions (
      token_hash TEXT PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
      expires_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS remote_print_jobs (
      id BIGSERIAL PRIMARY KEY,
      payload_json JSONB NOT NULL,
      created_by BIGINT REFERENCES app_users(id) ON DELETE SET NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'queued',
      lease_until TIMESTAMPTZ,
      result_note TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      completed_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS idx_remote_print_jobs_status_created ON remote_print_jobs(status,created_at);
    CREATE INDEX IF NOT EXISTS idx_remote_print_jobs_lease ON remote_print_jobs(lease_until);
    CREATE TABLE IF NOT EXISTS remote_pos_devices (
      device_id VARCHAR(120) PRIMARY KEY,
      device_name VARCHAR(120) NOT NULL,
      token_hash TEXT NOT NULL,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_seen TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS staff_chat_messages (
      id BIGSERIAL PRIMARY KEY,
      sender_id BIGINT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
      message TEXT NOT NULL CHECK (char_length(message) BETWEEN 1 AND 1000),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_staff_chat_messages_created ON staff_chat_messages(created_at DESC);
    CREATE TABLE IF NOT EXISTS drivers (
      id BIGSERIAL PRIMARY KEY, display_name VARCHAR(120) NOT NULL,
      username VARCHAR(80) UNIQUE NOT NULL, password_hash TEXT NOT NULL,
      active BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE drivers ADD COLUMN IF NOT EXISTS app_user_id BIGINT REFERENCES app_users(id);
    INSERT INTO drivers (display_name,username,password_hash) VALUES
      ('Máximo Palma','maximo','DISABLED_USE_APP_USERS_AUTH'),
      ('Claudio Scheid','claudio','DISABLED_USE_APP_USERS_AUTH')
    ON CONFLICT (username) DO UPDATE SET display_name=EXCLUDED.display_name;
    UPDATE drivers d SET app_user_id=u.id FROM app_users u WHERE d.username=u.username AND d.app_user_id IS NULL;

    -- Cuenta separada de Máximo como repartidor: conserva la contraseña vigente del administrador,
    -- pero tiene usuario y rol propios para no mezclar permisos administrativos y de reparto.
    INSERT INTO app_users (username,full_name,role,password_salt,password_hash,active,must_change_password)
    SELECT 'maximo_repartidor',full_name,'driver',password_salt,password_hash,active,FALSE
    FROM app_users WHERE username='maximo' AND password_hash IS NOT NULL AND password_salt IS NOT NULL
    ON CONFLICT (username) DO UPDATE SET
      full_name=EXCLUDED.full_name,
      role='driver',
      password_salt=EXCLUDED.password_salt,
      password_hash=EXCLUDED.password_hash,
      active=EXCLUDED.active,
      must_change_password=FALSE;

    UPDATE drivers SET app_user_id=(SELECT id FROM app_users WHERE username='maximo_repartidor')
    WHERE username='maximo' AND EXISTS (SELECT 1 FROM app_users WHERE username='maximo_repartidor');
    CREATE TABLE IF NOT EXISTS delivery_assignments (
      id BIGSERIAL PRIMARY KEY, order_id BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      driver_id BIGINT NOT NULL REFERENCES drivers(id), assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      status VARCHAR(30) NOT NULL DEFAULT 'assigned', delivered_at TIMESTAMPTZ
    );
    ALTER TABLE delivery_assignments ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ;
    UPDATE delivery_assignments SET delivered_at=assigned_at WHERE status='delivered' AND delivered_at IS NULL;
    CREATE TABLE IF NOT EXISTS extra_runs (
      id BIGSERIAL PRIMARY KEY, driver_id BIGINT NOT NULL REFERENCES drivers(id),
      description TEXT NOT NULL, destination TEXT, requested_amount_clp INTEGER NOT NULL DEFAULT 0,
      approved_amount_clp INTEGER, approval_status VARCHAR(20) NOT NULL DEFAULT 'pending',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), approved_at TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS shift_closings (
      id BIGSERIAL PRIMARY KEY, driver_id BIGINT NOT NULL REFERENCES drivers(id),
      shift_date DATE NOT NULL DEFAULT CURRENT_DATE, delivery_total_clp INTEGER NOT NULL DEFAULT 0,
      extra_total_clp INTEGER NOT NULL DEFAULT 0, grand_total_clp INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_external_payment_id ON orders(external_payment_id) WHERE external_payment_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at);
    CREATE INDEX IF NOT EXISTS idx_orders_delivery_status ON orders(delivery_status);
    CREATE INDEX IF NOT EXISTS idx_assignments_driver ON delivery_assignments(driver_id);
    CREATE INDEX IF NOT EXISTS idx_extra_runs_driver ON extra_runs(driver_id);
    CREATE TABLE IF NOT EXISTS delivery_tracking (
      id UUID PRIMARY KEY,
      public_token_hash TEXT NOT NULL UNIQUE,
      driver_token_hash TEXT NOT NULL,
      order_number VARCHAR(40) NOT NULL,
      delivery_address TEXT NOT NULL,
      locality VARCHAR(80) NOT NULL DEFAULT 'Linares',
      destination_latitude DOUBLE PRECISION,
      destination_longitude DOUBLE PRECISION,
      status VARCHAR(20) NOT NULL DEFAULT 'created' CHECK (status IN ('created','active','delivered','stopped','expired')),
      last_latitude DOUBLE PRECISION,
      last_longitude DOUBLE PRECISION,
      accuracy_m DOUBLE PRECISION,
      last_seen TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      started_at TIMESTAMPTZ,
      expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '4 hours'),
      ended_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS idx_delivery_tracking_expiry ON delivery_tracking(expires_at);
    CREATE INDEX IF NOT EXISTS idx_delivery_tracking_status ON delivery_tracking(status);
  `);
  await dbPool.query("DELETE FROM app_sessions WHERE expires_at < NOW()");
  const tempPassword = process.env.INITIAL_TEMP_PASSWORD;
  if (tempPassword) {
    for (const username of ["jefa", "maximo", "claudio"]) {
      const row = await dbPool.query("SELECT password_hash FROM app_users WHERE username=$1", [username]);
      if (row.rows[0] && !row.rows[0].password_hash) {
        const salt = randomBytes(16).toString("hex");
        const hash = scryptSync(tempPassword, salt, 64).toString("hex");
        await dbPool.query("UPDATE app_users SET password_salt=$1,password_hash=$2 WHERE username=$3", [salt, hash, username]);
      }
    }
  }
  console.log("PostgreSQL conectado; esquema inicial verificado.");
}


const deliveryFees = { "Linares":1990, "Longaví":3500, "Yerbas Buenas":3000, "Colbún":12000, "Villa Alegre":4000, "San Javier":5000, "Palmilla":5000, "Huapi Bajo":3000, "San Antonio":4000, "Jerusalén":3000, "Callejón San Martín":3000 };

// Usa el mismo catálogo que alimenta la web y la APK.
function getMenuProducts() {
  const menuPath = path.join(__dirname, "menu.json");
  const menu = JSON.parse(fs.readFileSync(menuPath, "utf8"));
  if (!menu || !Array.isArray(menu.products)) throw new Error("El catálogo compartido no está disponible.");
  const catalog = Object.create(null);
  for (const item of menu.products) {
    if (!item || typeof item.name !== "string" || !item.name.trim()) continue;
    const price = Number(item.price_clp);
    if (Number.isSafeInteger(price) && price > 0) catalog[item.name.trim()] = price;
  }
  return catalog;
}

function getMenuProductPrice(name, catalog) {
  const cleanName = String(name || "").trim();
  const baseName = cleanName.split(" · ")[0].trim();
  return catalog[cleanName] ?? catalog[baseName] ?? null;
}

function isOrderingOpen(){
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Santiago", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  const days = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const day = days[values.weekday];
  const minutes = Number(values.hour) * 60 + Number(values.minute);
  // Mar-Sáb: 17:30 a 23:59; Mié-Dom: 00:00 a 01:29, continuando turno anterior.
  const evening = day >= 2 && day <= 6 && minutes >= 17 * 60 + 30;
  const earlyMorning = (day >= 3 && day <= 6 || day === 0) && minutes < 90;
  return evening || earlyMorning;
}

function send(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY"
  });
  res.end(JSON.stringify(body));
}

// Límite básico por IP para reducir consultas automatizadas.
// Se usa la IP de la conexión directa y no cabeceras reenviadas por el cliente.
const requestBuckets = new Map();
let activePaymentCreations = 0;
const MAX_CONCURRENT_PAYMENT_CREATIONS = 5;
let paymentWindowStartedAt = Date.now();
let paymentWindowCount = 0;
const MAX_PAYMENT_CREATIONS_PER_MINUTE = 60;
// Protección adicional del buzón de sugerencias: pausa entre envíos y cupos por hora/día.
// Se mantiene en memoria del servidor y no modifica los límites de pagos.
const suggestionBuckets = new Map();
const addressSearchCache = new Map();
let lastNominatimRequestAt = 0;
function isSuggestionRateLimited(req) {
  const ip = req.socket.remoteAddress || "unknown";
  const now = Date.now();
  const oneMinute = 60 * 1000;
  const oneHour = 60 * 60 * 1000;
  const oneDay = 24 * oneHour;
  let entries = suggestionBuckets.get(ip) || [];
  entries = entries.filter((timestamp) => now - timestamp < oneDay);
  const lastSent = entries.length ? entries[entries.length - 1] : 0;
  const hourlyCount = entries.filter((timestamp) => now - timestamp < oneHour).length;
  if ((lastSent && now - lastSent < oneMinute) || hourlyCount >= 3 || entries.length >= 5) {
    suggestionBuckets.set(ip, entries);
    return true;
  }
  entries.push(now);
  suggestionBuckets.set(ip, entries);
  if (suggestionBuckets.size > 5000) {
    for (const [key, value] of suggestionBuckets) {
      if (!value.length || now - value[value.length - 1] >= oneDay) suggestionBuckets.delete(key);
    }
  }
  return false;
}
function isRateLimited(req, limit, windowMs) {
  const ip = req.socket.remoteAddress || "unknown";
  const now = Date.now();
  let bucket = requestBuckets.get(ip);
  if (!bucket || now - bucket.startedAt >= windowMs) {
    bucket = { startedAt: now, count: 0 };
    requestBuckets.set(ip, bucket);
  }
  bucket.count += 1;
  if (requestBuckets.size > 5000) {
    for (const [key, value] of requestBuckets) {
      if (now - value.startedAt >= windowMs) requestBuckets.delete(key);
    }
  }
  return bucket.count > limit;
}

async function readJson(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 50000) throw new Error("Pedido demasiado grande");
  }
  return JSON.parse(raw || "{}");
}

async function mpRequest(path, options = {}, tokenOverride = null) {
  const token = tokenOverride || process.env.MP_ACCESS_TOKEN;
  if (!token) throw new Error("Falta configurar la credencial de Mercado Pago correspondiente en Render");
  return fetch(`${MP_API}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${token}`,
      ...(options.headers || {})
    }
  });
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin;
  const allowedOrigins = new Set([
    FRONTEND_URL ? new URL(FRONTEND_URL).origin : "",
    "https://menu-la-pica-del-benjamin.onrender.com",
    "https://localhost",
    "http://localhost",
    "capacitor://localhost",
    "ionic://localhost"
  ].filter(Boolean));
  if (origin && allowedOrigins.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Idempotency-Key");
  res.setHeader("Access-Control-Allow-Credentials", "true");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    return res.end();
  }

  const requestPath = new URL(req.url, "http://localhost").pathname;

  // Portal de impresión remota: servido en el mismo origen para conservar la cookie segura.
  if (req.method === "GET" && requestPath === "/remoto") {
    const canonicalRemoteUrl = "https://menu-la-pica-del-benjamin-pago.onrender.com/remoto";
    if (String(req.headers.host || "").toLowerCase() === "menu-la-pica-del-benjamin.onrender.com") {
      res.writeHead(302, { "Location": canonicalRemoteUrl, "Cache-Control": "no-store" });
      return res.end();
    }
    try {
      const page = await fs.promises.readFile(path.join(__dirname, "remoto.html"));
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'" });
      return res.end(page);
    } catch (error) {
      console.error("No se pudo cargar remoto.html:", error.message);
      return send(res, 503, { error: "El acceso remoto no está disponible en este momento." });
    }
  }

  // Servir recursos gráficos del panel de reparto desde la carpeta icons.
  // Se restringe la ruta a /icons/ y se valida la ruta resuelta para impedir traversal.
  if (req.method === "GET" && requestPath.startsWith("/icons/")) {
    try {
      const relativeIconPath = decodeURIComponent(requestPath.slice("/icons/".length));
      const iconsRoot = path.resolve(__dirname, "icons");
      const iconPath = path.resolve(iconsRoot, relativeIconPath);
      if (!iconPath.startsWith(iconsRoot + path.sep) || !/\.(svg|png|jpe?g|webp|ico)$/i.test(iconPath)) {
        return send(res, 404, { error: "Recurso no encontrado." });
      }
      const icon = await fs.promises.readFile(iconPath);
      const ext = path.extname(iconPath).toLowerCase();
      const contentType = ({ ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".ico": "image/x-icon" })[ext];
      res.writeHead(200, { "Content-Type": contentType, "Cache-Control": "public, max-age=3600", "X-Content-Type-Options": "nosniff" });
      return res.end(icon);
    } catch (error) {
      if (error.code !== "ENOENT") console.error("No se pudo cargar recurso gráfico:", error.message);
      return send(res, 404, { error: "Recurso no encontrado." });
    }
  }

  // Servir el portal de personal en el mismo origen: el cierre de sesión del panel de reparto vuelve aquí.
  if (req.method === "GET" && requestPath === "/personal.html") {
    try {
      const page = await fs.promises.readFile(path.join(__dirname, "personal.html"));
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      return res.end(page);
    } catch (error) {
      console.error("No se pudo cargar personal.html:", error.message);
      return send(res, 503, { error: "El portal de personal no está disponible en este momento." });
    }
  }

  // Servir el panel interno desde el mismo origen que la API para conservar la cookie de sesión.
  if (req.method === "GET" && requestPath === "/reparto.html") {
    try {
      const page = await fs.promises.readFile(path.join(__dirname, "reparto.html"));
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      return res.end(page);
    } catch (error) {
      console.error("No se pudo cargar reparto.html:", error.message);
      return send(res, 503, { error: "El panel de reparto no está disponible en este momento." });
    }
  }

  // Autocompletado de direcciones: el navegador consulta este servidor y no proveedores externos directamente.
  if (req.method === "GET" && requestPath === "/api/direcciones") {
    if (isRateLimited(req, 30, 60_000)) return send(res, 429, { error: "Demasiadas búsquedas. Espera un momento." });
    const params = new URL(req.url, "http://localhost").searchParams;
    const typed = String(params.get("q") || "").trim().slice(0, 120);
    const locality = String(params.get("locality") || "Linares").trim().slice(0, 80);
    if (typed.length < 3) return send(res, 200, { features: [] });
    const query = [typed, locality, "Chile"].filter(Boolean).join(", ");
    const cacheKey = query.toLowerCase();
    const cached = addressSearchCache.get(cacheKey);
    if (cached && Date.now() - cached.at < 15 * 60_000) return send(res, 200, { features: cached.features, provider: cached.provider, cached: true });
    try {
      let features = [];
      let provider = "photon";
      try {
        const photonUrl = new URL("https://photon.komoot.io/api/");
        photonUrl.searchParams.set("q", query);
        photonUrl.searchParams.set("lat", "-35.846");
        photonUrl.searchParams.set("lon", "-71.593");
        photonUrl.searchParams.set("limit", "10");
        photonUrl.searchParams.set("lang", "es");
        const response = await fetch(photonUrl, { headers: { "User-Agent": "LaPicaDelBenjamin/1.0 address-autocomplete" }, signal: AbortSignal.timeout(6500) });
        if (!response.ok) throw new Error("Photon HTTP " + response.status);
        const data = await response.json();
        features = (data.features || []).filter(item => {
          const country = String(item.properties?.country || "").toLowerCase();
          return !country || country.includes("chile");
        });
      } catch (error) {
        console.warn("Photon address search unavailable:", error.message);
      }
      if (!features.length) {
        provider = "nominatim";
        // Nominatim exige uso moderado: limitar a una consulta por segundo y cachear resultados.
        const wait = Math.max(0, 1100 - (Date.now() - lastNominatimRequestAt));
        if (wait) await new Promise(resolve => setTimeout(resolve, wait));
        lastNominatimRequestAt = Date.now();
        const nominatimUrl = new URL("https://nominatim.openstreetmap.org/search");
        nominatimUrl.searchParams.set("q", query);
        nominatimUrl.searchParams.set("countrycodes", "cl");
        nominatimUrl.searchParams.set("format", "jsonv2");
        nominatimUrl.searchParams.set("addressdetails", "1");
        nominatimUrl.searchParams.set("limit", "10");
        const response = await fetch(nominatimUrl, {
          headers: { "User-Agent": "LaPicaDelBenjamin/1.0 (address autocomplete)" },
          signal: AbortSignal.timeout(8500)
        });
        if (!response.ok) throw new Error("Nominatim HTTP " + response.status);
        const results = await response.json();
        features = results.map(item => {
          const a = item.address || {};
          const street = a.road || a.pedestrian || a.residential || a.footway || item.name || "";
          return {
            type: "Feature",
            properties: {
              name: street,
              street,
              housenumber: a.house_number || "",
              city: a.city || a.town || a.village || a.municipality || a.county || locality,
              state: a.state || "",
              country: "Chile"
            },
            geometry: item.lon && item.lat ? { type: "Point", coordinates: [Number(item.lon), Number(item.lat)] } : null
          };
        });
      }
      addressSearchCache.set(cacheKey, { at: Date.now(), features, provider });
      if (addressSearchCache.size > 500) {
        for (const [key, value] of addressSearchCache) if (Date.now() - value.at > 15 * 60_000) addressSearchCache.delete(key);
      }
      return send(res, 200, { features, provider });
    } catch (error) {
      console.error("Address search failed:", error.message);
      return send(res, 502, { error: "No fue posible consultar los proveedores de direcciones." });
    }
  }




  // Calculadora de tarifa de reparto: geocodificación + ruta vial + estimación transparente.
  if (req.method === "POST" && requestPath === "/api/calcular-carrera") {
    if (isRateLimited(req, 12, 60_000)) return send(res,429,{error:"Hay muchas consultas seguidas. Espera un minuto e inténtalo nuevamente."});
    try {
      const data=await readJson(req);
      const origin=String(data.origin||"").trim().slice(0,180);
      const destination=String(data.destination||"").trim().slice(0,180);
      const locality=String(data.locality||"Linares").trim().slice(0,80);
      if(origin.length<5||destination.length<5) return send(res,400,{error:"Ingresa origen y destino con calle y comuna."});
      async function fetchJson(url,options={},timeoutMs=10000){
        const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),timeoutMs);
        try{const response=await fetch(url,{...options,signal:controller.signal});if(!response.ok)throw new Error("HTTP "+response.status);return await response.json();}
        finally{clearTimeout(timer)}
      }
      let nominatimQueue=Promise.resolve(),lastNominatimAt=0;
      async function googleMapsCoordinates(raw){
        if(!/^https?:\/\//i.test(raw))return null;
        let candidate=raw;
        const isGoogle=/google\.[^/]+\/maps|maps\.app\.goo\.gl|goo\.gl\/maps/i.test(raw);
        if(!isGoogle)return null;
        try{
          const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),9000);
          try{const response=await fetch(raw,{redirect:"follow",headers:{"User-Agent":"Mozilla/5.0 (compatible; LaPicaDelBenjamin/1.0)","Accept":"text/html"},signal:controller.signal});candidate=response.url||raw;}
          finally{clearTimeout(timer)}
        }catch(error){if(error.name==="AbortError")throw new Error("El enlace corto de Google Maps tardó demasiado en resolverse. Intenta pegar el enlace completo.");}
        const decoded=decodeURIComponent(candidate.replace(/&amp;/g,"&"));
        const patterns=[
          /!3d(-?\d{1,2}\.\d+)!4d(-?\d{1,3}\.\d+)/i,
          /@(-?\d{1,2}\.\d+),\s*(-?\d{1,3}\.\d+)/,
          /[?&](?:q|query|destination|ll)=(-?\d{1,2}\.\d+)%2C?(-?\d{1,3}\.\d+)/i,
          /[?&](?:q|query|destination|ll)=(-?\d{1,2}\.\d+),(-?\d{1,3}\.\d+)/i
        ];
        for(const pattern of patterns){const m=decoded.match(pattern);if(m){const lat=Number(m[1]),lon=Number(m[2]);if(Number.isFinite(lat)&&Number.isFinite(lon)&&lat>=-56&&lat<=-17&&lon>=-76&&lon<=-66)return {lat,lon,label:"Destino Google Maps"};}}
        return null;
      }
      async function locate(address){
        const mapsCoordinates=await googleMapsCoordinates(address);
        if(mapsCoordinates)return mapsCoordinates;
        const coordinateMatch=address.match(/^(?:GPS:\s*)?(-?\d{1,2}(?:\.\d+)?)\s*[,;]\s*(-?\d{1,3}(?:\.\d+)?)$/i);
        if(coordinateMatch){
          const lat=Number(coordinateMatch[1]),lon=Number(coordinateMatch[2]);
          if(Number.isFinite(lat)&&Number.isFinite(lon)&&lat>=-56&&lat<=-17&&lon>=-76&&lon<=-66)return {lat,lon,label:"Ubicación actual (GPS)"};
          throw new Error("Las coordenadas GPS no corresponden a Chile.");
        }
        const query=address+", "+locality+", Chile";
        let photonFailure="sin resultados";
        try{
          const u=new URL("https://photon.komoot.io/api/");
          u.searchParams.set("q",query);u.searchParams.set("lat","-35.846");u.searchParams.set("lon","-71.593");
          u.searchParams.set("limit","5");u.searchParams.set("lang","es");
          const j=await fetchJson(u,{headers:{"User-Agent":"LaPicaDelBenjamin/1.0 fare-calculator","Accept":"application/json"}},9000);
          const f=(j.features||[]).find(x=>String(x.properties?.country||"").toLowerCase().includes("chile")&&x.geometry?.coordinates?.length===2);
          if(f)return {lon:Number(f.geometry.coordinates[0]),lat:Number(f.geometry.coordinates[1]),label:[f.properties?.name,f.properties?.housenumber,f.properties?.city||f.properties?.town||f.properties?.county].filter(Boolean).join(" ")};
          photonFailure="Photon no encontró resultados en Chile";
        }catch(error){photonFailure="Photon: "+(error.name==="AbortError"?"tiempo agotado":error.message)}
        try{
          const task=nominatimQueue.then(async()=>{
            const wait=Math.max(0,1100-(Date.now()-lastNominatimAt));if(wait)await new Promise(resolve=>setTimeout(resolve,wait));
            lastNominatimAt=Date.now();
            const u=new URL("https://nominatim.openstreetmap.org/search");
            u.searchParams.set("format","jsonv2");u.searchParams.set("limit","1");u.searchParams.set("countrycodes","cl");u.searchParams.set("q",query);
            return await fetchJson(u,{headers:{"User-Agent":"LaPicaDelBenjamin/1.0 (delivery fare calculator)","Accept-Language":"es"},},12000);
          });
          nominatimQueue=task.catch(()=>{});
          const rows=await task,hit=rows?.[0];
          if(hit){const lat=Number(hit.lat),lon=Number(hit.lon);if(Number.isFinite(lat)&&Number.isFinite(lon))return {lat,lon,label:hit.name||hit.display_name||address};}
          throw new Error("Nominatim no encontró la dirección.");
        }catch(error){throw new Error("No pudimos ubicar «"+address+"». Verifica calle y comuna. "+photonFailure+"; respaldo: "+error.message)}
      }
      const [a,b]=await Promise.all([locate(origin),locate(destination)]);
      const coordinates=a.lon+","+a.lat+";"+b.lon+","+b.lat;
      const routeUrls=[
        "https://router.project-osrm.org/route/v1/driving/"+coordinates+"?overview=false&alternatives=false&steps=false",
        "https://routing.openstreetmap.de/routed-car/route/v1/driving/"+coordinates+"?overview=false&alternatives=false&steps=false"
      ];
      let route=null,routeFailures=[];
      for(const routeUrl of routeUrls){
        try{const candidate=await fetchJson(routeUrl,{},12000),candidateRoute=candidate.routes?.[0];if(candidate.code==="Ok"&&candidateRoute){route=candidateRoute;break}routeFailures.push(candidate.message||candidate.code||"sin ruta")}
        catch(error){routeFailures.push(error.name==="AbortError"?"tiempo agotado":error.message)}
      }
      if(!route)throw new Error("Los servicios de rutas no respondieron o no encontraron un camino. Detalle: "+routeFailures.join(" / "));
      const km=route.distance/1000,minutes=route.duration/60;
      if(!Number.isFinite(km)||km<=0||km>100)throw new Error("La distancia calculada no es válida para una entrega local.");
      // Estimación conservadora: tiempo del conductor + operación de moto + base de servicio.
      const operating=Math.round(km*2*220);
      const timeCost=Math.round(minutes*1.5*45);
      const base=700;
      const cost=base+operating+timeCost;
      const floor=Math.max(2000,Math.ceil(cost/500)*500);
      const suggested=Math.max(2000,Math.round((cost*1.28)/500)*500);
      const ceiling=Math.max(suggested,Math.round((cost*1.48)/500)*500);
      const result={origin:a.label||origin,destination:b.label||destination,distance_km:Number(km.toFixed(1)),duration_minutes:Math.max(1,Math.round(minutes)),estimated_cost_clp:cost,minimum_clp:floor,recommended_clp:suggested,upper_reference_clp:ceiling,breakdown:{base_clp:base,vehicle_round_trip_clp:operating,driver_time_clp:timeCost},currency:"CLP",provider:"OpenStreetMap / OSRM (con respaldo)"};
      let aiAdvice=null,aiEnabled=Boolean(process.env.OPENAI_API_KEY);
      if(aiEnabled){
        try{
          const prompt="Eres un asistente que orienta tarifas justas de reparto en Linares, Chile. Analiza esta estimación y responde en español chileno claro, máximo 90 palabras. No inventes datos ni cambies los valores calculados. Explica que es una referencia y que tráfico, lluvia, espera, seguridad y retorno pueden modificarla. Datos: "+JSON.stringify(result);
          const ai=await fetch("https://api.openai.com/v1/responses",{method:"POST",headers:{"Authorization":"Bearer "+process.env.OPENAI_API_KEY,"Content-Type":"application/json"},body:JSON.stringify({model:"gpt-4o-mini",input:prompt,max_output_tokens:160}),signal:AbortSignal.timeout(12000)});
          const aj=await ai.json();
          if(!ai.ok)throw new Error(aj.error?.message||"OpenAI no disponible");
          aiAdvice=String(aj.output_text||aj.output?.flatMap(x=>x.content||[]).map(x=>x.text||"").join(" ")||"").trim()||null;
        }catch(e){console.warn("Fare AI advice unavailable:",e.message);aiAdvice="La recomendación numérica se calculó con distancia y tiempo de ruta. La explicación de IA no está disponible temporalmente."}
      }
      return send(res,200,{...result,ai_enabled:aiEnabled,ai_advice:aiAdvice,notice:"Estimación orientativa. Confirma el monto con el local antes de aceptar la carrera."});
    }catch(error){
      console.error("Fare calculation:",error.message);
      return send(res,502,{error:error.message||"No se pudo calcular una tarifa."});
    }
  }


  // Buzón público de sugerencias: aislado de los flujos de pago.
  if (req.method === "POST" && requestPath === "/api/sugerencias") {
    if (isSuggestionRateLimited(req)) return send(res, 429, { error: "Para cuidar nuestro buzón, puedes enviar una sugerencia cada minuto, hasta 3 por hora y 5 al día. Gracias por tu comprensión." });
    try {
      const data = await readJson(req);
      // Campo trampa para bots: aceptar silenciosamente sin enviar correo.
      if (String(data.website || "").trim()) return send(res, 200, { ok: true });
      const name = String(data.name || "").trim().slice(0, 100);
      const message = String(data.message || "").trim();
      const type = String(data.type || "Sugerencia").trim();
      if (!message || message.length < 8 || message.length > 3000) {
        return send(res, 400, { error: "Escribe una sugerencia de entre 8 y 3000 caracteres." });
      }
      if (!["Sugerencia", "Problema con la página", "Idea para mejorar"].includes(type)) {
        return send(res, 400, { error: "Selecciona un tipo de mensaje válido." });
      }
      const apiKey = process.env.RESEND_API_KEY;
      const recipient = process.env.SUGGESTIONS_TO || "lapicadadelbenjamin@gmail.com";
      if (!apiKey || !recipient) {
        console.error("Falta RESEND_API_KEY o destinatario para sugerencias.");
        return send(res, 503, { error: "El buzón de sugerencias todavía no está disponible." });
      }
      const emailResponse = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          "Authorization": "Bearer " + apiKey,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          from: "La Picá del Benjamín <onboarding@resend.dev>",
          to: [recipient],
          subject: "Nueva sugerencia para La Picá del Benjamín: " + type,
          text: `¡Hola, equipo de La Picá del Benjamín!

Han recibido un nuevo comentario desde la tienda web.

DETALLES DEL COMENTARIO
Tipo: ${type}
Nombre: ${name || "No indicado"}
Fecha: ${new Date().toLocaleString("es-CL", { timeZone: "America/Santiago" })}

MENSAJE DEL CLIENTE
“${message}”

¡Gracias por seguir mejorando la experiencia de nuestros clientes!
La Picá del Benjamín`,
          html: (() => {
            const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
            return `<div style="margin:0;padding:32px 16px;background:#f7f3ef;font-family:Arial,sans-serif;color:#302720">
              <div style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #eadfd5;border-radius:16px;overflow:hidden">
                <div style="padding:26px 30px;background:#29211d;color:#ffffff">
                  <div style="font-size:13px;letter-spacing:1px;color:#f2c9a5">LA PICÁ DEL BENJAMÍN</div>
                  <h1 style="margin:10px 0 0;font-size:24px">¡Hola, equipo!</h1>
                  <p style="margin:8px 0 0;color:#f5e8df">Han recibido un nuevo comentario desde la tienda web.</p>
                </div>
                <div style="padding:28px 30px">
                  <h2 style="margin:0 0 16px;font-size:17px;color:#8f2d22">Detalles del comentario</h2>
                  <p style="margin:8px 0"><strong>Tipo:</strong> ${escapeHtml(type)}</p>
                  <p style="margin:8px 0"><strong>Nombre:</strong> ${escapeHtml(name || "No indicado")}</p>
                  <p style="margin:8px 0"><strong>Fecha:</strong> ${escapeHtml(new Date().toLocaleString("es-CL", { timeZone: "America/Santiago" }))}</p>
                  <div style="height:1px;background:#eee4dc;margin:22px 0"></div>
                  <h2 style="margin:0 0 12px;font-size:17px;color:#8f2d22">Mensaje del cliente</h2>
                  <div style="padding:18px;background:#faf6f2;border-left:4px solid #a52b21;border-radius:8px;line-height:1.7;white-space:pre-wrap;font-size:15px">${escapeHtml(message)}</div>
                  <p style="margin:26px 0 0;line-height:1.6">¡Gracias por seguir mejorando la experiencia de nuestros clientes!</p>
                  <p style="margin:8px 0 0;font-weight:bold;color:#8f2d22">La Picá del Benjamín</p>
                </div>
              </div>
            </div>`;
          })()
        }),
        signal: AbortSignal.timeout(20000)
      });
      const emailResult = await emailResponse.json().catch(() => ({}));
      if (!emailResponse.ok) {
        console.error("Resend rechazó la sugerencia:", emailResponse.status, emailResult.message || emailResult.name || "Error de envío");
        return send(res, 502, { error: "El servicio de correo no pudo aceptar el mensaje. Revisa la configuración de Resend." });
      }
      return send(res, 200, { ok: true, message: "¡Muchas gracias por tus comentarios! Tu opinión nos ayuda a mejorar La Picá del Benjamín. ¡Que tengas un excelente día!" });
    } catch (error) {
      console.error("Error enviando sugerencia:", error.message);
      return send(res, 502, { error: "No pudimos enviar tu mensaje. Intenta nuevamente más tarde." });
    }
  }

  // Autenticación de personal: sesión aleatoria en cookie HttpOnly y contraseña scrypt.
  if (req.method === "POST" && requestPath === "/api/personal/login") {
    if (!dbPool) return send(res, 503, { error: "Base de datos no disponible." });
    if (isRateLimited(req, 8, 60000)) return send(res, 429, { error: "Demasiados intentos. Espera un minuto." });
    try {
      const data = await readJson(req);
      const username = String(data.username || "").trim().toLowerCase();
      const password = String(data.password || "");
      const found = await dbPool.query("SELECT id,username,full_name,role,password_salt,password_hash,active,must_change_password FROM app_users WHERE username=$1", [username]);
      const user = found.rows[0];
      if (!user || !user.active || !user.password_hash || !user.password_salt) return send(res, 401, { error: "Usuario o contraseña incorrectos." });
      const candidate = scryptSync(password, user.password_salt, 64);
      const expected = Buffer.from(user.password_hash, "hex");
      if (candidate.length !== expected.length || !timingSafeEqual(candidate, expected)) return send(res, 401, { error: "Usuario o contraseña incorrectos." });
      const token = randomBytes(32).toString("hex");
      const tokenHash = createHash("sha256").update(token).digest("hex");
      await dbPool.query("INSERT INTO app_sessions(token_hash,user_id,expires_at) VALUES($1,$2,NOW()+INTERVAL '12 hours')", [tokenHash,user.id]);
      res.setHeader("Set-Cookie", "pb_session="+token+"; HttpOnly; Secure; SameSite=None; Partitioned; Path=/; Max-Age=43200");
      const normalizedRole = user.username === "jefa" ? "manager" : user.username === "maximo" ? "superadmin" : user.username === "claudio" ? "driver" : (user.role || "");
      return send(res, 200, { user: { username:user.username, full_name:user.full_name, role:normalizedRole }, mustChangePassword: user.must_change_password });
    } catch (error) { console.error("Login error:", error.message); return send(res, 400, { error: "No fue posible iniciar sesión." }); }
  }

  if (requestPath.startsWith("/api/personal/usuarios")) {
    const actor = await getStaffUser();
    if (!isSuperAdmin(actor)) return send(res,403,{error:"Solo el administrador TI puede administrar usuarios."});
    if (req.method === "GET" && requestPath === "/api/personal/usuarios") {
      const users = await dbPool.query("SELECT username,full_name,role,active,created_at FROM app_users ORDER BY created_at");
      return send(res,200,{users:users.rows});
    }
    if (req.method === "POST" && requestPath === "/api/personal/usuarios") {
      try {
        const d=await readJson(req), username=String(d.username||"").trim().toLowerCase(), fullName=String(d.full_name||"").trim(), role=String(d.role||"");
        if(!/^[a-z0-9._-]{3,40}$/.test(username)||!fullName||fullName.length>120||!["manager","driver"].includes(role)) return send(res,400,{error:"Datos inválidos. Usuario de 3 a 40 caracteres y rol permitido."});
        const saved=await dbPool.query("INSERT INTO app_users(username,full_name,role) VALUES($1,$2,$3) RETURNING username,full_name,role,active",[username,fullName,role]);
        if(role==="driver"){
          await dbPool.query("INSERT INTO drivers(display_name,username,password_hash,app_user_id) VALUES($1,$2,'DISABLED_USE_APP_USERS_AUTH',$3)",[fullName,username,(await dbPool.query("SELECT id FROM app_users WHERE username=$1",[username])).rows[0].id]);
        }
        return send(res,201,{user:saved.rows[0],message:"Usuario creado. Debe establecer su contraseña en el primer acceso."});
      } catch(e) { return send(res,409,{error:"No se pudo crear el usuario. Puede que el nombre ya exista."}); }
    }
    if (req.method === "POST" && requestPath === "/api/personal/usuarios/clave") {
      try {
        const d=await readJson(req), username=String(d.username||"").trim().toLowerCase(), password=String(d.password||"");
        if(!username||password.length<10) return send(res,400,{error:"La contraseña debe tener al menos 10 caracteres."});
        const salt=randomBytes(16).toString("hex"), hash=scryptSync(password,salt,64).toString("hex");
        const updated=await dbPool.query("UPDATE app_users SET password_salt=$1,password_hash=$2,must_change_password=TRUE WHERE username=$3 AND username<>'maximo' RETURNING username",[salt,hash,username]);
        if(!updated.rowCount) return send(res,404,{error:"Usuario no encontrado o no se permite restablecer la cuenta principal desde esta opción."});
        await dbPool.query("DELETE FROM app_sessions WHERE user_id=(SELECT id FROM app_users WHERE username=$1)",[username]);
        return send(res,200,{ok:true,message:"Contraseña restablecida; deberá cambiarla al ingresar."});
      } catch(e) { return send(res,400,{error:"No se pudo restablecer la contraseña."}); }
    }
    if (req.method === "POST" && requestPath === "/api/personal/usuarios/estado") {
      try {
        const d=await readJson(req), username=String(d.username||"").trim().toLowerCase(), active=d.active===true;
        if(!username||username==="maximo") return send(res,400,{error:"No puedes desactivar la cuenta principal."});
        const updated=await dbPool.query("UPDATE app_users SET active=$1 WHERE username=$2 RETURNING id",[active,username]);
        if(!updated.rowCount) return send(res,404,{error:"Usuario no encontrado."});
        if(!active) await dbPool.query("DELETE FROM app_sessions WHERE user_id=$1",[updated.rows[0].id]);
        return send(res,200,{ok:true});
      } catch(e) { return send(res,400,{error:"No se pudo cambiar el estado del usuario."}); }
    }
  }

  if (req.method === "POST" && requestPath === "/api/personal/logout") {
    const token = (req.headers.cookie || "").split(";").map(x=>x.trim()).find(x=>x.startsWith("pb_session="))?.slice(11);
    if (token && dbPool) await dbPool.query("DELETE FROM app_sessions WHERE token_hash=$1", [createHash("sha256").update(token).digest("hex")]);
    res.setHeader("Set-Cookie", "pb_session=; HttpOnly; Secure; SameSite=None; Partitioned; Path=/; Max-Age=0");
    return send(res, 200, { ok:true });
  }

  if (req.method === "GET" && requestPath === "/api/personal/me") {
    const token = (req.headers.cookie || "").split(";").map(x=>x.trim()).find(x=>x.startsWith("pb_session="))?.slice(11);
    if (!token || !dbPool) return send(res, 401, { error:"Sesión no válida." });
    const found = await dbPool.query("SELECT u.username,u.full_name,u.role FROM app_sessions s JOIN app_users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>NOW() AND u.active=TRUE", [createHash("sha256").update(token).digest("hex")]);
    if (!found.rowCount) return send(res, 401, { error:"Sesión vencida." });
    return send(res, 200, { user:found.rows[0] });
  }

  if (req.method === "POST" && requestPath === "/api/personal/cambiar-clave") {
    const token = (req.headers.cookie || "").split(";").map(x=>x.trim()).find(x=>x.startsWith("pb_session="))?.slice(11);
    if (!token || !dbPool) return send(res, 401, { error:"Inicia sesión nuevamente." });
    try {
      const data = await readJson(req);
      const password = String(data.password || "");
      if (password.length < 10) return send(res, 400, { error:"La nueva clave debe tener al menos 10 caracteres." });
      const session = await dbPool.query("SELECT user_id FROM app_sessions WHERE token_hash=$1 AND expires_at>NOW()", [createHash("sha256").update(token).digest("hex")]);
      if (!session.rowCount) return send(res, 401, { error:"Sesión vencida." });
      const salt = randomBytes(16).toString("hex");
      const hash = scryptSync(password, salt, 64).toString("hex");
      await dbPool.query("UPDATE app_users SET password_salt=$1,password_hash=$2,must_change_password=FALSE WHERE id=$3", [salt,hash,session.rows[0].user_id]);
      return send(res, 200, { ok:true, message:"Contraseña actualizada." });
    } catch (error) { console.error("Password update error:",error.message); return send(res,400,{error:"No fue posible cambiar la contraseña."}); }
  }



  // Seguimiento privado de entregas: el token público solo permite ver UN pedido;
  // el token del repartidor se conserva en la APK y autoriza publicar GPS/detenerlo.
  if (requestPath === "/seguimiento" && req.method === "GET") {
    const page = `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>Seguimiento de entrega</title><link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css"><style>body{margin:0;background:#0d1118;color:#fff;font-family:Arial,sans-serif}.wrap{max-width:720px;margin:auto;padding:18px}.card{background:#1b202a;border:1px solid #414957;border-radius:20px;padding:18px;margin:12px 0}.brand{color:#f6bd50;font-weight:900;letter-spacing:1px}h1{font-size:24px;margin:8px 0}#map{height:55vh;min-height:320px;border-radius:16px;overflow:hidden}.muted{color:#b9c0cb}.status{color:#83e2ad;font-weight:800}.notice{font-size:13px;color:#aeb6c2}</style></head><body><main class="wrap"><div class="brand">PANEL DE GESTIÓN · LA PICÁ DEL BENJAMÍN</div><section class="card"><h1>🚘 Sigue tu pedido</h1><div id="state" class="status">Consultando pedido…</div><p id="address" class="muted"></p><p id="updated" class="notice"></p></section><div id="map"></div><section class="card notice">La ubicación se muestra solo mientras el repartidor mantiene activo el seguimiento. Al entregar el pedido, el mapa dejará de actualizarse.</section></main><script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script><script>const token=new URLSearchParams(location.search).get('token');let map,marker,destination,routeLine;async function refresh(){if(!token){document.getElementById('state').textContent='Enlace inválido';return}try{const r=await fetch('/api/tracking/public/'+encodeURIComponent(token),{cache:'no-store'}),d=await r.json();if(!r.ok)throw Error(d.error||'No se pudo consultar el pedido');document.getElementById('address').textContent='Destino: '+d.address+', '+d.locality;const labels={created:'Pedido registrado. El repartidor aún no inicia el seguimiento.',active:'🟢 Tu pedido está en camino.',waiting:'Esperando señal GPS del repartidor. La última ubicación ya no se muestra.',delivered:'✅ Pedido entregado. El seguimiento finalizó.',stopped:'El seguimiento fue detenido por el repartidor.',expired:'El enlace de seguimiento venció.'};document.getElementById('state').textContent=labels[d.status]||'Estado no disponible';document.getElementById('updated').textContent=d.last_seen?'Última actualización: '+new Date(d.last_seen).toLocaleTimeString('es-CL'):'Esperando la ubicación del repartidor';if(!window.L)return; if(!map){map=L.map('map').setView([-35.8466,-71.5931],14);L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:19,attribution:'© OpenStreetMap'}).addTo(map)}if(d.destination_latitude&&d.destination_longitude){const p=[d.destination_latitude,d.destination_longitude];if(!destination)destination=L.marker(p).addTo(map).bindPopup('Destino de entrega');else destination.setLatLng(p)}if(d.last_latitude&&d.last_longitude){const p=[d.last_latitude,d.last_longitude];if(!marker)marker=L.marker(p).addTo(map).bindPopup('Repartidor');else marker.setLatLng(p);if(destination){const bounds=L.latLngBounds(p,[d.destination_latitude,d.destination_longitude]);map.fitBounds(bounds.pad(.2))}else map.setView(p,15)}else if(marker){map.removeLayer(marker);marker=null}}catch(e){document.getElementById('state').textContent=e.message}}refresh();setInterval(refresh,7000);</script></body></html>`;
    res.writeHead(200,{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store","Referrer-Policy":"no-referrer","X-Content-Type-Options":"nosniff","X-Frame-Options":"DENY"});return res.end(page);
  }
  if (requestPath === "/api/tracking/create" && req.method === "POST") {
    if (!dbPool) return send(res,503,{error:"Base de datos no disponible."});
    if (isRateLimited(req,10,60000)) return send(res,429,{error:"Demasiadas solicitudes. Espera un minuto."});
    try {
      const d=await readJson(req),address=String(d.address||"").trim().slice(0,500),locality=String(d.locality||"Linares").trim().slice(0,80),orderNumber=String(d.order_number||"").trim().slice(0,40);
      const lat=d.destination_latitude==null?null:Number(d.destination_latitude),lon=d.destination_longitude==null?null:Number(d.destination_longitude);
      if(address.length<4||!orderNumber||orderNumber.length>40)return send(res,400,{error:"Dirección o número de pedido inválido."});
      if((lat!==null&&(!Number.isFinite(lat)||lat < -90||lat > 90))||(lon!==null&&(!Number.isFinite(lon)||lon < -180||lon > 180)))return send(res,400,{error:"Coordenadas de destino inválidas."});
      const id=randomUUID(),publicToken=randomBytes(24).toString("hex"),driverToken=randomBytes(32).toString("hex");
      await dbPool.query("INSERT INTO delivery_tracking(id,public_token_hash,driver_token_hash,order_number,delivery_address,locality,destination_latitude,destination_longitude) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",[id,createHash("sha256").update(publicToken).digest("hex"),createHash("sha256").update(driverToken).digest("hex"),orderNumber,address,locality,lat,lon]);
      return send(res,201,{ok:true,id,driver_token:driverToken,tracking_url:"https://menu-la-pica-del-benjamin-pago.onrender.com/seguimiento?token="+publicToken,expires_in_minutes:240});
    } catch(error){console.error("Tracking create:",error.message);return send(res,500,{error:"No se pudo crear el seguimiento."});}
  }
  if (requestPath.startsWith("/api/tracking/") && req.method === "POST" && !requestPath.endsWith("/create")) {
    if (!dbPool) return send(res,503,{error:"Base de datos no disponible."});
    if (isRateLimited(req,30,60000)) return send(res,429,{error:"Actualizaciones demasiado frecuentes."});
    try {
      const id=requestPath.split("/")[3],bearer=String(req.headers.authorization||"").replace(/^Bearer\\s+/i,"").trim();
      if(!/^[0-9a-f-]{36}$/i.test(id)||!bearer)return send(res,401,{error:"Autorización de seguimiento inválida."});
      const hash=createHash("sha256").update(bearer).digest("hex"),found=await dbPool.query("SELECT id,status FROM delivery_tracking WHERE id=$1 AND driver_token_hash=$2 AND expires_at>NOW()",[id,hash]);
      if(!found.rowCount)return send(res,404,{error:"Seguimiento no encontrado o vencido."});
      const d=await readJson(req);
      if(d.action==="stop"||d.action==="delivered"){
        const status=d.action==="delivered"?"delivered":"stopped";
        await dbPool.query("UPDATE delivery_tracking SET status=$1,ended_at=NOW(),last_latitude=NULL,last_longitude=NULL,accuracy_m=NULL WHERE id=$2",[status,id]);
        return send(res,200,{ok:true,status});
      }
      const lat=Number(d.latitude),lon=Number(d.longitude),accuracy=d.accuracy==null?null:Number(d.accuracy);
      if(!Number.isFinite(lat)||lat < -90||lat > 90||!Number.isFinite(lon)||lon < -180||lon > 180)return send(res,400,{error:"Coordenadas GPS inválidas."});
      if(found.rows[0].status!=="created"&&found.rows[0].status!=="active")return send(res,409,{error:"Este seguimiento ya fue cerrado."});
      await dbPool.query("UPDATE delivery_tracking SET status='active',last_latitude=$1,last_longitude=$2,accuracy_m=$3,last_seen=NOW(),started_at=COALESCE(started_at,NOW()) WHERE id=$4",[lat,lon,Number.isFinite(accuracy)?accuracy:null,id]);
      return send(res,200,{ok:true,status:"active"});
    }catch(error){console.error("Tracking update:",error.message);return send(res,400,{error:"No se pudo actualizar la ubicación."});}
  }
  if (requestPath.startsWith("/api/tracking/public/") && req.method === "GET") {
    if(!dbPool)return send(res,503,{error:"Seguimiento no disponible."});
    if(isRateLimited(req,60,60000))return send(res,429,{error:"Demasiadas consultas. Espera un momento."});
    try{
      const token=decodeURIComponent(requestPath.slice("/api/tracking/public/".length));
      if(!/^[a-f0-9]{48}$/i.test(token))return send(res,404,{error:"Enlace de seguimiento inválido."});
      const hash=createHash("sha256").update(token).digest("hex");
      await dbPool.query("UPDATE delivery_tracking SET status='expired',ended_at=COALESCE(ended_at,NOW()),last_latitude=NULL,last_longitude=NULL WHERE expires_at<=NOW() AND status IN ('created','active')");
      const q=await dbPool.query("SELECT order_number,delivery_address,locality,destination_latitude,destination_longitude,status,last_latitude,last_longitude,last_seen,expires_at FROM delivery_tracking WHERE public_token_hash=$1",[hash]);
      if(!q.rowCount)return send(res,404,{error:"Pedido no encontrado o enlace inválido."});
      const x=q.rows[0],stale=x.status==='active'&&(!x.last_seen||Date.now()-new Date(x.last_seen).getTime()>45000);return send(res,200,{order_number:x.order_number,address:x.delivery_address,locality:x.locality,status:stale?'waiting':x.status,last_latitude:stale?null:x.last_latitude,last_longitude:stale?null:x.last_longitude,last_seen:x.last_seen,destination_latitude:x.destination_latitude,destination_longitude:x.destination_longitude,expires_at:x.expires_at});
    }catch(error){console.error("Tracking public:",error.message);return send(res,500,{error:"No se pudo consultar el seguimiento."});}
  }

  async function getStaffUser() {
    const token = (req.headers.cookie || "").split(";").map(x=>x.trim()).find(x=>x.startsWith("pb_session="))?.slice(11);
    if (!token || !dbPool) return null;
    const result = await dbPool.query("SELECT u.id,u.username,u.full_name,u.role,u.must_change_password FROM app_sessions s JOIN app_users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>NOW() AND u.active=TRUE", [createHash("sha256").update(token).digest("hex")]);
    return result.rows[0] || null;
  }
  function isSuperAdmin(staff) { return Boolean(staff && staff.role === "superadmin"); }
  function normalizedStaffRole(staff) { const role=String(staff?.role||"").trim().toLowerCase(); if(role) return role; const username=String(staff?.username||"").trim().toLowerCase(); return username==="jefa"?"manager":username==="maximo"?"superadmin":username==="claudio"?"driver":""; }
  function canManageOrders(staff) { return Boolean(staff && ["superadmin","manager","jefatura","jefa","jefe"].includes(normalizedStaffRole(staff))); }
  // Canal independiente POS: pairing autenticado una vez; después consulta usando token del dispositivo.
  async function authenticateRemotePosDevice() {
    const bearer=String(req.headers.authorization||"").replace(/^Bearer\s+/i,"").trim();
    if(!bearer||!dbPool)return null;
    const hash=createHash("sha256").update(bearer).digest("hex");
    const result=await dbPool.query("SELECT device_id,device_name FROM remote_pos_devices WHERE token_hash=$1 AND active=TRUE",[hash]);
    if(!result.rowCount)return null;
    await dbPool.query("UPDATE remote_pos_devices SET last_seen=NOW() WHERE device_id=$1",[result.rows[0].device_id]);
    return result.rows[0];
  }
  if(requestPath==="/api/remoto/pos/pair"&&req.method==="POST"){
    const staff=await getStaffUser();
    if(!canManageOrders(staff)||staff.must_change_password)return send(res,403,{error:"Autorización de jefatura requerida."});
    if(!dbPool)return send(res,503,{error:"Base de datos no disponible."});
    try{
      const d=await readJson(req),deviceId=String(d.device_id||"").trim().slice(0,120),deviceName=String(d.device_name||"POS local").trim().slice(0,120)||"POS local";
      if(!deviceId)return send(res,400,{error:"Identificador de dispositivo inválido."});
      const token=randomBytes(32).toString("hex"),hash=createHash("sha256").update(token).digest("hex");
      await dbPool.query("INSERT INTO remote_pos_devices(device_id,device_name,token_hash,active,last_seen) VALUES($1,$2,$3,TRUE,NOW()) ON CONFLICT(device_id) DO UPDATE SET device_name=EXCLUDED.device_name,token_hash=EXCLUDED.token_hash,active=TRUE,last_seen=NOW()",[deviceId,deviceName,hash]);
      return send(res,200,{ok:true,token,device_id:deviceId,message:"POS emparejado para comandas remotas."});
    }catch(error){console.error("Remote POS pairing:",error.message);return send(res,500,{error:"No se pudo emparejar el POS."});}
  }
  if(requestPath==="/api/remoto/pos/poll"&&req.method==="GET"){
    const device=await authenticateRemotePosDevice();
    if(!device)return send(res,401,{error:"POS no emparejado o token inválido."});
    try{
      const rows=await dbPool.query("SELECT id,payload_json,created_at FROM remote_print_jobs WHERE status IN ('queued','failed') ORDER BY created_at ASC LIMIT 50");
      return send(res,200,{ok:true,device:device.device_name,jobs:rows.rows});
    }catch(error){console.error("Remote POS poll:",error.message);return send(res,503,{error:"No se pudo consultar la cola remota."});}
  }
  if(requestPath==="/api/remoto/pos/resultado"&&req.method==="POST"){
    const device=await authenticateRemotePosDevice();
    if(!device)return send(res,401,{error:"POS no emparejado o token inválido."});
    try{
      const d=await readJson(req),id=Number(d.job_id),status=String(d.status||""),note=String(d.note||"").trim().slice(0,300);
      if(!Number.isSafeInteger(id)||id<1||!["printed","failed"].includes(status))return send(res,400,{error:"Resultado inválido."});
      const updated=await dbPool.query("UPDATE remote_print_jobs SET status=$1,result_note=$2,completed_at=NOW(),lease_until=NULL WHERE id=$3 AND status IN ('queued','failed','processing') RETURNING id",[status,note||null,id]);
      if(!updated.rowCount)return send(res,409,{error:"Comanda ya procesada."});
      return send(res,200,{ok:true});
    }catch(error){console.error("Remote POS result:",error.message);return send(res,400,{error:"No se pudo guardar el resultado."});}
  }
  // Pedidos manuales remotos: solo administrador y jefatura.
  if (requestPath === "/api/remoto/pedidos" && req.method === "POST") {
    const staff = await getStaffUser();
    if (!canManageOrders(staff) || staff.must_change_password) return send(res, 403, { error: "Acceso remoto requiere administrador o jefatura con contraseña actualizada." });
    if (!dbPool) return send(res, 503, { error: "Base de datos no disponible." });
    if (isRateLimited(req, 20, 60000)) return send(res, 429, { error: "Demasiados pedidos remotos. Espera un minuto." });
    try {
      const d = await readJson(req);
      const order = String(d.order || "").trim().slice(0, 3000);
      const phone = String(d.phone || "").trim().slice(0, 30);
      const name = String(d.name || "").trim().slice(0, 120);
      const address = String(d.address || "").trim().slice(0, 500);
      const notes = String(d.notes || "").trim().slice(0, 1000);
      const total = Number(d.total_clp);
      if (order.length < 3 || !Number.isSafeInteger(total) || total < 0 || total > 1000000) {
        return send(res, 400, { error: "Escribe el pedido y un total válido (hasta $1.000.000)." });
      }
      const payload = { order, phone, name, address, notes, total_clp: total, created_at: new Date().toISOString(), sender: staff.full_name };
      const saved = await dbPool.query("INSERT INTO remote_print_jobs(payload_json,created_by) VALUES($1::jsonb,$2) RETURNING id,created_at", [JSON.stringify(payload),staff.id]);
      return send(res, 201, { ok: true, job_id: saved.rows[0].id, created_at: saved.rows[0].created_at, message: "Pedido enviado al POS del local." });
    } catch (error) {
      console.error("Remote print order create:", error.message);
      return send(res, 400, { error: "No se pudo enviar el pedido remoto." });
    }
  }

  // Diagnóstico temporal y seguro de comandas remotas: solo jefatura/admin, no altera estados ni reclama trabajos.
  if (requestPath === "/api/remoto/diagnostico" && req.method === "GET") {
    const staff = await getStaffUser();
    if (!canManageOrders(staff) || staff.must_change_password) return send(res, 403, { error: "Acceso de jefatura/admin requerido." });
    if (!dbPool) return send(res, 503, { error: "Base de datos no disponible." });
    try {
      const rows = await dbPool.query(
        "SELECT id,status,created_at,completed_at,result_note,payload_json->>'order' AS order_text,payload_json->>'total_clp' AS total_clp,payload_json->>'notes' AS notes,payload_json->>'sender' AS sender FROM remote_print_jobs ORDER BY created_at DESC LIMIT 30"
      );
      return send(res, 200, { ok: true, checked_at: new Date().toISOString(), count: rows.rows.length, jobs: rows.rows });
    } catch (error) {
      console.error("Remote queue diagnostics:", error.message);
      return send(res, 503, { error: "No se pudo revisar la cola remota." });
    }
  }


  // Bandeja durable del POS: consulta de solo lectura, no reclama ni cambia estados. Se conserva /cola como alias compatible.
  if ((requestPath === "/api/remoto/bandeja" || requestPath === "/api/remoto/cola") && req.method === "GET") {
    const staff = await getStaffUser();
    if (!canManageOrders(staff) || staff.must_change_password) return send(res, 403, { error: "Sesión autorizada con contraseña actualizada requerida." });
    if (!dbPool) return send(res, 503, { error: "Base de datos no disponible." });
    try {
      const queued = await dbPool.query(
        "SELECT id,payload_json,created_at FROM remote_print_jobs WHERE status IN ('queued','failed') OR (status='processing' AND lease_until<NOW()) ORDER BY created_at ASC LIMIT 50",
      );
      return send(res, 200, { ok: true, jobs: queued.rows });
    } catch (error) {
      console.error("Remote queue poll:", error.message);
      return send(res, 503, { error: "No se pudo consultar la cola remota." });
    }
  }

  // POS confirma resultado de impresión; no se permite reescribir trabajos ya finalizados.
  if (requestPath === "/api/remoto/resultado" && req.method === "POST") {
    const staff = await getStaffUser();
    if (!canManageOrders(staff)) return send(res, 403, { error: "Sesión autorizada requerida." });
    if (!dbPool) return send(res, 503, { error: "Base de datos no disponible." });
    try {
      const d = await readJson(req);
      const id = Number(d.job_id), status = String(d.status || "");
      const note = String(d.note || "").trim().slice(0, 300);
      if (!Number.isSafeInteger(id) || id < 1 || !["printed","failed"].includes(status)) return send(res, 400, { error: "Resultado de impresión inválido." });
      const updated = await dbPool.query("UPDATE remote_print_jobs SET status=$1,result_note=$2,completed_at=NOW(),lease_until=NULL WHERE id=$3 AND status IN ('queued','failed','processing') RETURNING id", [status,note||null,id]);
      if (!updated.rowCount) return send(res, 409, { error: "El trabajo ya fue procesado o venció su reserva." });
      return send(res, 200, { ok: true });
    } catch (error) {
      console.error("Remote print ack:", error.message);
      return send(res, 400, { error: "No se pudo guardar el resultado de impresión." });
    }
  }

  function canUsePaymentTestMode(staff) {
    return Boolean(staff && ["superadmin","manager"].includes(staff.role) &&
      String(process.env.MP_ACCESS_TOKEN_TEST || "").trim());
  }
  if (req.method === "GET" && requestPath === "/api/personal/test-mode") {
    const staff = await getStaffUser();
    return send(res, 200, { allowed: canUsePaymentTestMode(staff) });
  }

  if (requestPath.startsWith("/api/reparto/")) {
    if (!dbPool) return send(res,503,{error:"Base de datos no disponible."});
    const staff = await getStaffUser();
    if (!staff) return send(res,401,{error:"Inicia sesión para continuar."});
    if (requestPath === "/api/reparto/chat" && req.method === "GET") {
      if (!["driver","manager","superadmin"].includes(staff.role)) return send(res,403,{error:"No tienes acceso al chat interno."});
      try {
        const result = await dbPool.query(
          "SELECT m.id,m.sender_id,u.full_name AS sender_name,u.role AS sender_role,m.message,m.created_at FROM (SELECT * FROM staff_chat_messages ORDER BY id DESC LIMIT 100) m JOIN app_users u ON u.id=m.sender_id ORDER BY m.id ASC"
        );
        return send(res,200,{messages:result.rows,current_user_id:staff.id});
      } catch (error) {
        console.error("Staff chat read:",error.message);
        return send(res,500,{error:"No se pudieron cargar los mensajes."});
      }
    }
    if (requestPath === "/api/reparto/chat" && req.method === "POST") {
      if (!["driver","manager","superadmin"].includes(staff.role)) return send(res,403,{error:"No tienes acceso al chat interno."});
      if (isRateLimited(req,20,60000)) return send(res,429,{error:"Espera un momento antes de enviar más mensajes."});
      try {
        const data=await readJson(req);
        const message=String(data.message||"").trim();
        if(!message || message.length>1000) return send(res,400,{error:"El mensaje debe tener entre 1 y 1000 caracteres."});
        const result=await dbPool.query(
          "INSERT INTO staff_chat_messages(sender_id,message) VALUES($1,$2) RETURNING id,sender_id,message,created_at",
          [staff.id,message]
        );
        return send(res,201,{ok:true,message:{...result.rows[0],sender_name:staff.full_name,sender_role:staff.role}});
      } catch(error) {
        console.error("Staff chat send:",error.message);
        return send(res,500,{error:"No se pudo enviar el mensaje."});
      }
    }
    if (requestPath === "/api/reparto/confirmar-transferencia" && req.method === "POST") {
      if (!["manager","superadmin"].includes(staff.role)) return send(res,403,{error:"Solo jefatura puede confirmar transferencias."});
      try {
        const data=await readJson(req), id=Number(data.order_id);
        if(!Number.isInteger(id)||id<1) return send(res,400,{error:"Pedido inválido."});
        const result=await dbPool.query(
          "UPDATE orders SET payment_status='paid',updated_at=NOW() WHERE id=$1 AND source='online' AND payment_status='transfer_pending' AND LOWER(COALESCE(approval_status,''))<>'rejected' AND LOWER(COALESCE(delivery_status,''))<>'rejected' AND NOT EXISTS (SELECT 1 FROM delivery_assignments da WHERE da.order_id=orders.id AND LOWER(COALESCE(da.status,''))='rejected') RETURNING id,order_number,customer_name,customer_phone,customer_email,total_clp",
          [id]
        );
        if(!result.rowCount) return send(res,409,{error:"El pedido no existe o la transferencia ya fue revisada."});
        return send(res,200,{ok:true,order:result.rows[0]});
      } catch(e) { console.error("Transfer confirmation:",e.message); return send(res,500,{error:"No se pudo confirmar la transferencia."}); }
    }
    if (requestPath === "/api/reparto/pedidos" && req.method === "GET") {
      const params = [];
      const requestedDate = String(new URL(req.url,"http://localhost").searchParams.get("date") || "");
      const selectedDate = /^\d{4}-\d{2}-\d{2}$/.test(requestedDate) ? requestedDate : new Intl.DateTimeFormat("en-CA",{timeZone:"America/Santiago",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
      params.push(selectedDate);
      if (staff.role === "driver") params.push(staff.id);
      const managerView = ["manager","superadmin"].includes(staff.role);
      const result = await dbPool.query(
        "SELECT o.id,o.order_number,o.customer_name,o.customer_phone,o.customer_email,o.delivery_address,o.locality,o.delivery_latitude,o.delivery_longitude,o.delivery_method,o.total_clp,o.delivery_fee_clp,o.external_payment_id,o.payment_status,o.delivery_status,o.approval_status,o.approval_note,o.items_json,o.notes,o.source,o.created_at,a.id AS assignment_id,a.status AS assignment_status,a.delivered_at,d.display_name AS driver_name FROM orders o LEFT JOIN LATERAL (SELECT da.* FROM delivery_assignments da WHERE da.order_id=o.id ORDER BY da.assigned_at DESC LIMIT 1) a ON TRUE LEFT JOIN drivers d ON d.id=a.driver_id WHERE (o.created_at AT TIME ZONE 'America/Santiago')::date=$1::date " +
        (managerView ? "" : "AND o.approval_status='approved' AND LOWER(COALESCE(o.delivery_method,'')) IN ('delivery','despacho') AND (LOWER(COALESCE(o.payment_status,'')) IN ('approved','paid') OR (o.source IN ('cash','whatsapp','in_person') AND a.status IN ('assigned','picked_up'))) ") +
        (staff.role === "driver" ? "AND d.app_user_id=$2 " : "") +
        "ORDER BY o.created_at DESC LIMIT 500", params);
      return send(res,200,{orders:result.rows,role:staff.role,date:selectedDate});
    }
    if (requestPath === "/api/reparto/rechazar-lote" && req.method === "POST") {
      if (staff.role !== "manager") return send(res,403,{error:"Solo la jefatura puede rechazar pedidos en lote."});
      try {
        const data=await readJson(req);
        const ids=[...new Set((Array.isArray(data.order_ids)?data.order_ids:[]).map(Number).filter(n=>Number.isInteger(n)&&n>0))];
        const note=String(data.note||"Rechazado por jefatura").trim().slice(0,500);
        if(!ids.length||ids.length>100) return send(res,400,{error:"Selecciona entre 1 y 100 pedidos pendientes."});
        const result=await dbPool.query(
          "UPDATE orders SET approval_status='rejected',approved_by=$1,approved_at=NOW(),approval_note=$2,updated_at=NOW() WHERE id=ANY($3::bigint[]) AND approval_status='pending' RETURNING id,order_number",
          [staff.id,note,ids]
        );
        return send(res,200,{ok:true,rejected:result.rowCount,orders:result.rows});
      } catch(error) {
        console.error("Bulk order rejection:",error.message);
        return send(res,400,{error:"No se pudieron rechazar los pedidos seleccionados."});
      }
    }
    if (requestPath === "/api/reparto/aprobar-pedido" && req.method === "POST") {
      if (staff.role !== "manager") return send(res,403,{error:"Solo la jefa del local puede aprobar o rechazar pedidos."});
      try {
        const d=await readJson(req), id=Number(d.order_id), approved=d.approved===true, note=String(d.note||"").trim().slice(0,500);
        if(!Number.isInteger(id)||id<1) return send(res,400,{error:"Pedido inválido."});
        const result=await dbPool.query(
          "UPDATE orders SET approval_status=$1,approved_by=$2,approved_at=NOW(),approval_note=$3,updated_at=NOW() WHERE id=$4 AND approval_status='pending' RETURNING order_number",
          [approved?"approved":"rejected",staff.id,note||null,id]
        );
        if(!result.rowCount) return send(res,409,{error:"El pedido ya fue revisado o no existe."});
        return send(res,200,{ok:true,approval_status:approved?"approved":"rejected",order_number:result.rows[0].order_number});
      } catch(e) { console.error("Order approval:",e.message); return send(res,400,{error:"No se pudo registrar la decisión."}); }
    }
    if (requestPath === "/api/reparto/asignar-lote" && req.method === "POST") {
      if (!canManageOrders(staff)) return send(res,403,{error:"No tienes permisos para asignar pedidos."});
      try {
        const data=await readJson(req), ids=[...new Set((Array.isArray(data.order_ids)?data.order_ids:[]).map(Number).filter(n=>Number.isInteger(n)&&n>0))], username=String(data.driver_username||"");
        if(!ids.length||ids.length>100||!["maximo","claudio"].includes(username)) return send(res,400,{error:"Selecciona pedidos y un repartidor válido."});
        const driver=await dbPool.query("SELECT id FROM drivers WHERE username=$1 AND active=TRUE",[username]);
        if(!driver.rowCount) return send(res,404,{error:"Repartidor no encontrado."});
        const client=await dbPool.connect();
        try {
          await client.query("BEGIN");
          const eligible=await client.query("SELECT o.id FROM orders o WHERE o.id=ANY($1::int[]) AND o.approval_status='approved' AND (o.payment_status IN ('approved','paid') OR o.source IN ('cash','whatsapp','in_person')) AND o.delivery_method IN ('Delivery','delivery','despacho') AND NOT EXISTS (SELECT 1 FROM delivery_assignments da WHERE da.order_id=o.id AND da.status IN ('assigned','picked_up')) FOR UPDATE",[ids]);
          if(eligible.rowCount!==ids.length) throw new Error("Uno o más pedidos ya fueron asignados, no están pagados o no son delivery. Actualiza la lista.");
          for(const id of ids){
            await client.query("UPDATE delivery_assignments SET status='reassigned' WHERE order_id=$1 AND status IN ('assigned','picked_up')",[id]);
            await client.query("INSERT INTO delivery_assignments(order_id,driver_id,status) VALUES($1,$2,'assigned')",[id,driver.rows[0].id]);
            await client.query("UPDATE orders SET delivery_status='assigned',updated_at=NOW() WHERE id=$1",[id]);
          }
          await client.query("COMMIT");
        } catch(e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
        return send(res,200,{ok:true,assigned:ids.length});
      } catch(e) { return send(res,409,{error:e.message||"No se pudieron asignar los pedidos."}); }
    }
    if (requestPath === "/api/reparto/asignar" && req.method === "POST") {
      if (!canManageOrders(staff)) return send(res,403,{error:"No tienes permisos para asignar pedidos."});
      try {
        const data=await readJson(req), orderId=Number(data.order_id), username=String(data.driver_username||"");
        if(!Number.isInteger(orderId)||orderId<1||!["maximo","claudio"].includes(username)) return send(res,400,{error:"Pedido o repartidor inválido."});
        const eligible=await dbPool.query("SELECT o.id FROM orders o WHERE o.id=$1 AND o.approval_status='approved' AND LOWER(COALESCE(o.payment_status,'')) IN ('approved','paid') AND LOWER(COALESCE(o.delivery_method,'')) IN ('delivery','despacho') AND NOT EXISTS (SELECT 1 FROM delivery_assignments da WHERE da.order_id=o.id AND da.status IN ('assigned','picked_up'))",[orderId]);
        if(!eligible.rowCount) return send(res,409,{error:"El pedido ya fue asignado o no está pagado y listo para delivery."});
        const driver=await dbPool.query("SELECT id FROM drivers WHERE username=$1 AND active=TRUE",[username]);
        if(!driver.rowCount) return send(res,404,{error:"Repartidor no encontrado."});
        const client=await dbPool.connect();
        try {
          await client.query("BEGIN");
          await client.query("UPDATE delivery_assignments SET status='reassigned' WHERE order_id=$1 AND status IN ('assigned','picked_up')",[orderId]);
          await client.query("INSERT INTO delivery_assignments(order_id,driver_id,status) VALUES($1,$2,'assigned')",[orderId,driver.rows[0].id]);
          await client.query("UPDATE orders SET delivery_status='assigned',updated_at=NOW() WHERE id=$1",[orderId]);
          await client.query("COMMIT");
        } catch(e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
        return send(res,200,{ok:true});
      } catch(e) { return send(res,400,{error:"No se pudo asignar el pedido."}); }
    }

    if (requestPath === "/api/reparto/orden-manual" && req.method === "POST") {
      if (!canManageOrders(staff)) return send(res,403,{error:"No tienes permisos para registrar pedidos manuales."});
      let client;
      try {
        const d=await readJson(req);
        const name=String(d.customer_name||"").trim(), phone=String(d.customer_phone||"").trim();
        const address=String(d.delivery_address||"").trim(), locality=String(d.locality||"").trim();
        const method=String(d.delivery_method||"Delivery");
        const total=Number(d.total_clp), zone=d.delivery_zone==="far"?"far":"normal";
        const source=["cash","whatsapp","in_person"].includes(d.source)?d.source:"cash";
        const username=String(d.driver_username||"");
        if(!name||!Number.isInteger(total)||total<=0||total>1000000||!["Delivery","Retiro en el local"].includes(method)) return send(res,400,{error:"Datos de pedido inválidos."});
        if(method==="Delivery"&&(!address||!locality||!["maximo","claudio"].includes(username))) return send(res,400,{error:"Falta dirección, localidad o repartidor asignado."});
        const driverFee=method==="Delivery"?(zone==="far"?3000:2000):0;
        const items=Array.isArray(d.items)?d.items:[];
        client=await dbPool.connect();
        await client.query("BEGIN");
        let driver=null;
        if(method==="Delivery"){
          const found=await client.query("SELECT id,display_name FROM drivers WHERE username=$1 AND active=TRUE FOR UPDATE",[username]);
          if(!found.rowCount) throw new Error("El repartidor seleccionado no está disponible.");
          driver=found.rows[0];
        }
        const saved=await client.query(
          "INSERT INTO orders(source,customer_name,customer_phone,delivery_address,locality,delivery_method,total_clp,payment_status,delivery_status,items_json,notes,driver_fee_clp,delivery_zone,delivery_latitude,delivery_longitude,approval_status,approved_by,approved_at) VALUES($1,$2,$3,$4,$5,$6,$7,'pending',$8,$9::jsonb,$10,$11,$12,$13,$14,'approved',$15,NOW()) RETURNING id",
          [source,name,phone||null,address||null,locality||null,method,total,method==="Delivery"?"assigned":"pending",JSON.stringify(items),String(d.notes||""),driverFee,zone,null,null,staff.id]
        );
        const id=saved.rows[0].id, number="PB-"+String(id).padStart(6,"0");
        await client.query("UPDATE orders SET order_number=$1 WHERE id=$2",[number,id]);
        if(driver) await client.query("INSERT INTO delivery_assignments(order_id,driver_id,status) VALUES($1,$2,'assigned')",[id,driver.id]);
        await client.query("COMMIT");
        return send(res,201,{ok:true,order_number:number,driver_fee_clp:driverFee,driver_name:driver?.display_name||null});
      } catch(e) {
        if(client) await client.query("ROLLBACK").catch(()=>{});
        console.error("Manual order:",e.message);
        return send(res,400,{error:e.message||"No se pudo registrar el pedido."});
      } finally { if(client) client.release(); }
    }
    if (requestPath === "/api/reparto/extras" && req.method === "GET") {
      const q=["superadmin","manager"].includes(staff.role)
        ? await dbPool.query("SELECT e.id,e.description,e.destination,e.requested_amount_clp,e.approved_amount_clp,e.approval_status,e.created_at,d.display_name AS driver_name FROM extra_runs e JOIN drivers d ON d.id=e.driver_id ORDER BY e.created_at DESC LIMIT 200")
        : await dbPool.query("SELECT e.id,e.description,e.destination,e.requested_amount_clp,e.approved_amount_clp,e.approval_status,e.created_at,d.display_name AS driver_name FROM extra_runs e JOIN drivers d ON d.id=e.driver_id WHERE d.app_user_id=$1 ORDER BY e.created_at DESC LIMIT 100",[staff.id]);
      return send(res,200,{extras:q.rows});
    }
    if (requestPath === "/api/reparto/extras" && req.method === "POST") {
      if(!["driver","superadmin"].includes(staff.role)) return send(res,403,{error:"Solo repartidores pueden solicitar carreras extra."});
      try {
        const d=await readJson(req), description=String(d.description||"").trim(), destination=String(d.destination||"").trim(), amount=Number(d.amount);
        if(!description||!Number.isInteger(amount)||amount<0||amount>200000) return send(res,400,{error:"Descripción o monto inválido."});
        const driver=await dbPool.query("SELECT id FROM drivers WHERE app_user_id=$1 AND active=TRUE",[staff.id]);
        if(!driver.rowCount) return send(res,404,{error:"Perfil de repartidor no configurado."});
        const saved=await dbPool.query("INSERT INTO extra_runs(driver_id,description,destination,requested_amount_clp) VALUES($1,$2,$3,$4) RETURNING id",[driver.rows[0].id,description,destination,amount]);
        return send(res,201,{ok:true,id:saved.rows[0].id,approval_status:"pending"});
      } catch(e) { return send(res,400,{error:"No se pudo registrar la carrera extra."}); }
    }
    if (requestPath === "/api/reparto/extras/aprobar" && req.method === "POST") {
      if(staff.role!=="manager") return send(res,403,{error:"Solo el perfil de jefatura puede aprobar o rechazar carreras extra."});
      try {
        const d=await readJson(req), id=Number(d.id), approved=d.approved===true, amount=Number(d.amount);
        if(!Number.isInteger(id)||id<1||(approved&&(!Number.isInteger(amount)||amount<0||amount>200000))) return send(res,400,{error:"Datos de aprobación inválidos."});
        const result=await dbPool.query("UPDATE extra_runs SET approval_status=$1,approved_amount_clp=$2,approved_at=NOW() WHERE id=$3 AND approval_status='pending' RETURNING id", [approved?"approved":"rejected",approved?amount:null,id]);
        if(!result.rowCount) return send(res,404,{error:"Carrera no encontrada o ya revisada."});
        return send(res,200,{ok:true});
      } catch(e) { return send(res,400,{error:"No se pudo revisar la carrera."}); }
    }
    if (requestPath === "/api/reparto/cierre" && req.method === "GET") {
      // Jefatura y Administrador TI consultan el cierre global; cada repartidor solo ve sus propios registros.
      let driverId=null;
      if(staff.role==="driver"){
        const driver=await dbPool.query("SELECT id FROM drivers WHERE app_user_id=$1 AND active=TRUE",[staff.id]);
        driverId=driver.rows[0]?.id||null;
        if(!driverId) return send(res,404,{error:"Tu usuario todavía no está vinculado a un perfil de repartidor. Solicita a administración que lo configure."});
      }
      const params=driverId?[driverId]:[];
      const where=driverId?"AND da.driver_id=$1":"";
      const deliveries=await dbPool.query(
        "SELECT o.order_number,o.created_at,o.delivery_address,o.locality,o.driver_fee_clp,o.delivery_zone,o.delivery_status,d.display_name AS driver_name FROM delivery_assignments da JOIN orders o ON o.id=da.order_id JOIN drivers d ON d.id=da.driver_id WHERE da.status='delivered' "+where+" ORDER BY o.created_at DESC LIMIT 500",params);
      const extras=await dbPool.query(
        "SELECT e.description,e.destination,e.requested_amount_clp,e.approved_amount_clp,e.approval_status,e.created_at,d.display_name AS driver_name FROM extra_runs e JOIN drivers d ON d.id=e.driver_id WHERE e.approval_status='approved' "+(driverId?"AND e.driver_id=$1 ":"")+"ORDER BY e.created_at DESC LIMIT 500",params);
      const totals=await dbPool.query(
        "SELECT d.display_name,COALESCE(SUM(o.driver_fee_clp),0)::int AS delivery_total FROM delivery_assignments da JOIN orders o ON o.id=da.order_id JOIN drivers d ON d.id=da.driver_id WHERE da.status='delivered' "+where+" GROUP BY d.id,d.display_name",params);
      return send(res,200,{deliveries:deliveries.rows,extras:extras.rows,totals:totals.rows});
    }
    if (requestPath === "/api/reparto/estado" && req.method === "POST") {
      try {
        const data=await readJson(req), orderId=Number(data.order_id), status=String(data.status||"");
        if(!Number.isInteger(orderId)||!["picked_up","delivered"].includes(status)) return send(res,400,{error:"Estado inválido."});
        const assignment=await dbPool.query("SELECT da.id FROM delivery_assignments da JOIN drivers d ON d.id=da.driver_id WHERE da.order_id=$1 AND da.status IN ('assigned','picked_up') AND ($2='superadmin' OR d.app_user_id=$3) ORDER BY da.assigned_at DESC LIMIT 1",[orderId,staff.role,staff.id]);
        if(!assignment.rowCount) return send(res,404,{error:"Pedido no asignado a tu cuenta."});
        await dbPool.query("UPDATE delivery_assignments SET status=$1,delivered_at=CASE WHEN $1='delivered' THEN NOW() ELSE delivered_at END WHERE id=$2",[status,assignment.rows[0].id]);
        await dbPool.query("UPDATE orders SET delivery_status=$1,updated_at=NOW() WHERE id=$2",[status,orderId]);
        return send(res,200,{ok:true});
      } catch(e) { return send(res,400,{error:"No se pudo actualizar el pedido."}); }
    }
  }


  if (req.method === "POST" && requestPath === "/api/mercadopago/webhook") {
    try {
      const secret = process.env.MP_WEBHOOK_SECRET;
      if (!secret) return send(res, 503, { error: "Webhook secret not configured." });

      const url = new URL(req.url, "http://localhost");
      const data = await readJson(req);
      // Mercado Pago documents data.id in the query string; body fallback helps
      // with compatible test senders. Preserve the original value for HMAC.
      const id = String(url.searchParams.get("data.id") || data?.data?.id || "");
      const signature = String(req.headers["x-signature"] || "");
      const requestId = String(req.headers["x-request-id"] || "");
      const ts = signature.match(/(?:^|,)\s*ts=([^,]+)/)?.[1];
      const v1 = signature.match(/(?:^|,)\s*v1=([^,]+)/)?.[1];

      if (!id || !ts || !v1 || !requestId) {
        return send(res, 401, { error: "Invalid webhook signature." });
      }

      // Reject stale signatures (5-minute tolerance) to reduce replay risk.
      const timestampMs = Number(ts) * 1000;
      if (!Number.isFinite(timestampMs) || Math.abs(Date.now() - timestampMs) > 5 * 60 * 1000) {
        return send(res, 401, { error: "Expired webhook signature." });
      }

      const manifest = "id:" + id + ";request-id:" + requestId + ";ts:" + ts + ";";
      const expected = createHmac("sha256", secret).update(manifest).digest("hex");
      const a = Buffer.from(expected, "hex");
      const b = Buffer.from(v1, "hex");
      if (a.length !== b.length || !timingSafeEqual(a, b)) {
        return send(res, 401, { error: "Invalid webhook signature." });
      }

      // The simulator can send a synthetic Data ID that is not a real Order.
      // A validly signed event is acknowledged even when that resource is absent.
      const response = await mpRequest("/v1/orders/" + encodeURIComponent(id));
      const order = await response.json();
      if (response.status === 404) {
        console.log("MP webhook validado; recurso de prueba no encontrado:", id);
        return send(res, 200, { received: true, resource_found: false });
      }
      if (!response.ok) {
        console.error("MP webhook: consulta de orden fallida", response.status);
        return send(res, 502, { error: "Could not verify order with Mercado Pago." });
      }

      const paid = Number(order.total_paid_amount || 0);
      const total = Number(order.total_amount || 0);
      const approved = order.status === "processed" && total > 0 && paid >= total;
      if (dbPool) {
        await dbPool.query(
          "UPDATE orders SET payment_status=$1,updated_at=NOW() WHERE external_payment_id=$2",
          [approved ? "approved" : String(order.status || "pending"), id]
        );
      }
      return send(res, 200, { received: true, resource_found: true });
    } catch (e) {
      console.error("MP webhook:", e.message);
      return send(res, 400, { error: "Webhook processing failed." });
    }
  }

  if (req.method === "GET" && requestPath === "/api/salud-db") {
    if (!dbPool) return send(res, 503, { database: "not_configured" });
    try {
      await dbPool.query("SELECT 1");
      return send(res, 200, { database: "connected" });
    } catch (error) {
      console.error("PostgreSQL health check failed:", error.message);
      return send(res, 503, { database: "unavailable" });
    }
  }

  if (req.method === "GET" && req.url === "/") {
    return send(res, 200, { status: "Servidor activo", ordering_open: isOrderingOpen(), hours: "Martes a sábado, 17:30 a 01:30 (America/Santiago)" });
  }

  // Consultar la orden directamente en Mercado Pago; nunca confiar en el estado de la URL.
  const orderMatch = req.method === "GET" && req.url.match(/^\/api\/orden\/([A-Za-z0-9_-]+)$/);
  if (orderMatch) {
    if (isRateLimited(req, 20, 60_000)) {
      return send(res, 429, { error: "Demasiadas consultas. Espera un minuto e inténtalo nuevamente." });
    }
    try {
      const orderId = orderMatch[1];
      const response = await mpRequest(`/v1/orders/${encodeURIComponent(orderId)}`);
      const order = await response.json();
      if (!response.ok) {
        console.error("Error consultando orden:", order);
        return send(res, response.status, { error: "No se pudo verificar el pago en Mercado Pago." });
      }

      const paid = Number(order.total_paid_amount || 0);
      const total = Number(order.total_amount || 0);
      const approved = order.status === "processed" && total > 0 && paid >= total;
      if (dbPool) {
        await dbPool.query(
          "UPDATE orders SET payment_status=$1,updated_at=NOW() WHERE external_payment_id=$2",
          [approved ? "approved" : String(order.status || "pending"), orderId]
        );
      }

      // Nunca devolver dirección, teléfono ni otros datos personales al navegador.
      const delivery = Boolean(order.payer?.address || order.shipment?.address);

      return send(res, 200, {
        approved,
        status: order.status || "unknown",
        status_detail: order.status_detail || "",
        delivery
      });
    } catch (error) {
      console.error(error);
      return send(res, 500, { error: "No fue posible verificar el estado del pago." });
    }
  }

  if (req.method === "POST" && new URL(req.url,"http://localhost").pathname === "/api/crear-transferencia") {
    if (!dbPool) return send(res,503,{error:"Base de datos no disponible. Inténtalo más tarde."});
    if (!isOrderingOpen() && !isSuperAdmin(await getStaffUser())) return send(res,403,{error:"Estamos fuera de horario. Los pedidos están disponibles de martes a sábado, de 17:30 a 01:30."});
    if (isRateLimited(req,10,60000)) return send(res,429,{error:"Has enviado varios pedidos. Espera un minuto."});
    try {
      const data=await readJson(req);
      if(!Array.isArray(data.items)||!data.items.length||data.items.length>50) return send(res,400,{error:"El carrito está vacío o contiene demasiados productos."});
      const customerName=String(data.customer?.name||"").trim().slice(0,120);
      const customerEmail=String(data.customer?.email||"").trim().toLowerCase().slice(0,254);
      const customerPhone=String(data.customer?.phone||"").trim().slice(0,30);
      const method=String(data.delivery?.method||"");
      const address=String(data.delivery?.address||"").trim().slice(0,500);
      const locality=String(data.delivery?.locality||"").trim().slice(0,80);
      if(!customerName||!customerEmail||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) return send(res,400,{error:"Completa nombre y correo electrónico válido."});
      if(!["Delivery","Retiro en el local"].includes(method)) return send(res,400,{error:"Selecciona delivery o retiro en el local."});
      if(method==="Delivery"&&(!address||!Object.prototype.hasOwnProperty.call(deliveryFees,locality))) return send(res,400,{error:"Completa una dirección y localidad de despacho válida."});
      const menuProducts=getMenuProducts();
       let subtotal=0;
      const items=data.items.map(item=>{
const name=String(item.name||"").trim(),quantity=Number(item.quantity);
const price=getMenuProductPrice(name,menuProducts);
if(!price||!Number.isInteger(quantity)||quantity<1||quantity>30||Number(item.unit_price)!==price) throw new Error("Producto, cantidad o precio inválido: "+name);

        subtotal+=price*quantity;
        return {name,quantity,unit_price:price};
      });
      const fee=method==="Delivery"?deliveryFees[locality]:0,total=subtotal+fee;
      if(Number(data.total_clp)!==total||Number(data.delivery?.fee_clp||0)!==fee) return send(res,400,{error:"El total del pedido no coincide. Actualiza el menú e inténtalo nuevamente."});
      const saved=await dbPool.query(
        "INSERT INTO orders (source,customer_name,customer_phone,customer_email,delivery_address,locality,delivery_method,total_clp,payment_status,delivery_status,approval_status,items_json,notes,delivery_fee_clp,delivery_latitude,delivery_longitude) VALUES ('online',$1,$2,$3,$4,$5,$6,$7,'transfer_pending','pending','pending',$8::jsonb,$9,$10,$11,$12) RETURNING id",
        [customerName,customerPhone,customerEmail,method==="Delivery"?address:null,method==="Delivery"?locality:null,method,total,JSON.stringify(items),String(data.notes||"").slice(0,1000),fee,method==="Delivery"&&Number.isFinite(Number(data.delivery?.latitude))?Number(data.delivery.latitude):null,method==="Delivery"&&Number.isFinite(Number(data.delivery?.longitude))?Number(data.delivery.longitude):null]
      );
      const id=saved.rows[0].id,orderNumber="PB-"+String(id).padStart(6,"0");
      await dbPool.query("UPDATE orders SET order_number=$1 WHERE id=$2",[orderNumber,id]);
      return send(res,201,{ok:true,order_id:id,order_number:orderNumber,payment_status:"transfer_pending"});
    } catch(e) {
      console.error("Transfer order creation:",e.message);
      return send(res,400,{error:e.message||"No se pudo registrar el pedido por transferencia."});
    }
  }

  const paymentStaff = req.method === "POST" && new URL(req.url, "http://localhost").pathname === "/api/crear-orden"
    ? await getStaffUser() : null;
  const paymentTestAllowed = canUsePaymentTestMode(paymentStaff);

  if (req.method === "POST" && new URL(req.url, "http://localhost").pathname === "/api/crear-orden" && false && !paymentTestAllowed) {
    return send(res, 423, { error: "Los pagos públicos siguen bloqueados durante la preparación. Para pruebas internas se requiere una sesión autorizada y credenciales TEST de Mercado Pago." });
  }

  if (req.method === "POST" && req.url === "/api/crear-orden" && !isOrderingOpen() && !paymentTestAllowed) {
    return send(res, 403, { error: "Los pedidos y pagos públicos están fuera de horario. El modo de prueba interno requiere credenciales TEST y una sesión autorizada." });
  }

  if (req.method !== "POST" || req.url !== "/api/crear-orden") {
    return send(res, 404, { error: "No encontrado" });
  }

  const now = Date.now();
  if (now - paymentWindowStartedAt >= 60_000) { paymentWindowStartedAt = now; paymentWindowCount = 0; }
  if (paymentWindowCount >= MAX_PAYMENT_CREATIONS_PER_MINUTE) { res.setHeader("Retry-After","60"); return send(res,429,{error:"Hay mucha demanda de pagos. Espera un minuto e inténtalo nuevamente."}); }
  if (activePaymentCreations >= MAX_CONCURRENT_PAYMENT_CREATIONS) { res.setHeader("Retry-After","5"); return send(res,503,{error:"Estamos procesando varios pagos. Tu pedido no se ha cobrado; espera unos segundos e inténtalo nuevamente."}); }
  const idempotencyKey = String(req.headers["idempotency-key"] || "");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return send(res,400,{error:"No se pudo validar el intento de pago. Actualiza la página e inténtalo nuevamente."});
  paymentWindowCount++; activePaymentCreations++;

  try {
    if (!FRONTEND_URL) throw new Error("Falta configurar FRONTEND_URL en Render con la URL pública de tu menú.");

    const data = await readJson(req);
    if (!Array.isArray(data.items) || !data.items.length) throw new Error("Carrito vacío");

    const customerName = String(data.customer?.name || "").trim();
    const customerEmail = String(data.customer?.email || "").trim().toLowerCase();
    const method = String(data.delivery?.method || "");
    const address = String(data.delivery?.address || "").trim();
    const locality = String(data.delivery?.locality || "");

    if (!customerName) throw new Error("Falta el nombre del cliente.");
    if (!customerEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) {
  throw new Error("Ingresa un correo electrónico válido.");
}
    if (method === "Delivery" && !address) throw new Error("Falta la dirección de despacho.");
    if (method === "Delivery" && !Object.prototype.hasOwnProperty.call(deliveryFees, locality)) throw new Error("Selecciona una localidad de despacho válida.");
    if (method !== "Delivery") throw new Error("La tienda online acepta exclusivamente pedidos con delivery.");

    let total = 0;
    const menuProducts = getMenuProducts();
    const items = data.items.map(item => {
      const price = getMenuProductPrice(item.name, menuProducts);
      if (!price || !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 30 || Number(item.unit_price) !== price) {
        throw new Error("Producto, cantidad o precio inválido.");
      }
      total += price * item.quantity;
      return { title: item.name, quantity: item.quantity, unit_price: String(price) };
    });

    const deliveryFee = method === "Delivery" ? deliveryFees[locality] : 0;
    if (deliveryFee > 0) { total += deliveryFee; items.push({ title: `Despacho a ${locality}`, quantity: 1, unit_price: String(deliveryFee) }); }
    if (Number(data.total_clp) !== total) throw new Error("El total del pedido no coincide.");

    const returnUrl = `${FRONTEND_URL}/?pago=retorno`;
    const payload = {
      type: "online",
      processing_mode: "manual",
      capture_mode: "automatic_async",
      total_amount: String(total),
      external_reference: randomUUID(),
      description: "Pedido La Picá del Benjamín",
     payer: {
  email: customerEmail,
  ...(method === "Delivery" ? {
    address: {
      street_name: address,
      city: locality
    }
  } : {})
},
      items,
      config: {
        online: {
          success_url: returnUrl,
          failure_url: returnUrl,
          pending_url: returnUrl,
          auto_return: "approved"
        }
      }
    };
    const response = await mpRequest("/v1/orders", {
      method: "POST",
      headers: { "X-Idempotency-Key": idempotencyKey },
      body: JSON.stringify(payload)
    }, paymentTestAllowed ? process.env.MP_ACCESS_TOKEN_TEST : null);

    const result = await response.json();
    console.log("MP DIAGNOSTICO DELIVERY:", JSON.stringify({
  method,
  hasShipmentRequest: Boolean(payload.shipment),
  shipmentKeys: Object.keys(payload.shipment || {}),
  hasShipmentResponse: Boolean(result?.shipment),
  checkoutUrlPresent: Boolean(result?.checkout_url),
  clientTokenPresent: Boolean(result?.client_token),
  status: result?.status
}));
    console.log("MP RESPUESTA SEGURA:", JSON.stringify({
  id: result?.id,
  type: result?.type,
  processing_mode: result?.processing_mode,
  status: result?.status,
  status_detail: result?.status_detail,
  checkout_url: result?.checkout_url || null,
  application_id: result?.integration_data?.application_id,
  config: result?.config
}, null, 2));
    console.log("MP HTTP:", response.status);
console.log("MP campos:", Object.keys(result || {}));
console.log("MP order ID:", Boolean(result?.id));
console.log("MP checkout URL:", Boolean(result?.checkout_url));
console.log("MP status:", result?.status);
    console.log("MP status_detail:", result?.status_detail);
console.log("MP config online:", Object.keys(result?.config?.online || {}));
console.log("MP country:", result?.country_code);
    console.log("MP application ID:", result?.integration_data?.application_id);
    if (!response.ok) {
      console.error("Mercado Pago:", result);
      return send(res, response.status, { error: "Mercado Pago rechazó la creación de la orden. Revisa los logs de Render." });
    }
    if (!result.checkout_url || !result.id) throw new Error("Mercado Pago no devolvió checkout_url o el ID de la orden.");
    if (dbPool) {
      const saved = await dbPool.query(
        "INSERT INTO orders (source,external_payment_id,external_reference,customer_name,customer_phone,customer_email,delivery_address,locality,delivery_method,total_clp,payment_status,delivery_status,items_json,notes,delivery_fee_clp,delivery_latitude,delivery_longitude) VALUES ('online',$1,$2,$3,$4,$5,$6,$7,$8,$9,'pending','pending',$10::jsonb,$11,$12,$13,$14) ON CONFLICT DO NOTHING RETURNING id",
        [String(result.id),payload.external_reference,customerName,String(data.customer?.phone||"").trim(),customerEmail,method==="Delivery"?address:null,method==="Delivery"?locality:null,method,total,JSON.stringify(data.items),String(data.notes||""),deliveryFee,method==="Delivery"&&data.delivery?.latitude!==null&&data.delivery?.latitude!==undefined&&data.delivery?.latitude!==""&&Number.isFinite(Number(data.delivery.latitude))?Number(data.delivery.latitude):null,method==="Delivery"&&data.delivery?.longitude!==null&&data.delivery?.longitude!==undefined&&data.delivery?.longitude!==""&&Number.isFinite(Number(data.delivery.longitude))?Number(data.delivery.longitude):null]
      );
      let savedOrderId = saved.rows[0]?.id;
      if (!savedOrderId) { const existing = await dbPool.query("SELECT id FROM orders WHERE external_payment_id=$1 LIMIT 1",[String(result.id)]); savedOrderId = existing.rows[0]?.id; }
      if (savedOrderId) { const orderNumber = "PB-" + String(savedOrderId).padStart(6,"0"); await dbPool.query("UPDATE orders SET order_number=COALESCE(order_number,$1) WHERE id=$2",[orderNumber,savedOrderId]); }
    }

    return send(res, 200, { checkout_url: result.checkout_url, order_id: result.id });
  } catch (error) {
    console.error(error);
    return send(res, 400, { error: error.message || "No fue posible crear la orden." });
  } finally {
    activePaymentCreations = Math.max(0, activePaymentCreations - 1);
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("Servidor de pagos iniciado en puerto " + PORT);
  initializeDatabase().catch(error => {
    console.error("PostgreSQL no disponible; pagos siguen activos:", error.message);
  });
});
