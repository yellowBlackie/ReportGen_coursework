import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import multer from 'multer';
import { query, withTransaction } from './db.js';
import { blocksToHtml, extractVariables, validateBlocks } from './template.js';
import { getTemplate, buildReport } from './service.js';
import { toPdf } from './pdf.js';
import { sanitizeTemplateHtml, docxToHtml } from './importer.js';
import { describeParameters, validateSettings, sourceValues, retainSettingsFor } from './parameters.js';
import { archiveSupported, activeTemplateFilter, requireArchive } from './archive.js';
import { deleteAccountData, requireAccountDeletion } from './account.js';
import {
  scheduleSupported,
  parseSchedule,
  resolveSubscriptionParameters,
  requireSchedule,
  runParameters,
  attentionFor,
  MAX_SUBSCRIPTIONS,
} from './subscriptions.js';
import { initialRun } from './schedule.js';
import { wakeScheduler } from './scheduler.js';
import { HttpError, ValidationError, isUuid } from './errors.js';
import { withAdminGuard, assertActingAdmin } from './adminGuard.js';
import {
  verificationRequired,
  newToken,
  saveToken,
  markUnsent,
  confirmEmail,
  sendVerificationEmail,
  RESEND_COOLDOWN_SEC,
} from './verification.js';

const app = express();
app.disable('x-powered-by');
// Без TRUST_PROXY заголовку X-Forwarded-For не довіряємо; для Vercel → Render потрібно 2.
const TRUST_PROXY = process.env.TRUST_PROXY?.trim();
if (TRUST_PROXY) app.set('trust proxy', /^\d+$/.test(TRUST_PROXY) ? Number(TRUST_PROXY) : TRUST_PROXY);
// Render доступний і напряму, в обхід Vercel, і тоді X-Forwarded-For можна підробити. Vercel додає
// до кожного запиту секретний заголовок, тож без нього запит відхиляється. /api/health лишається
// відкритим для перевірок Render і зовнішнього пінгу.
const ORIGIN_SECRET = process.env.ORIGIN_SECRET;
const digest = value => createHash('sha256').update(value).digest();
app.use((req, res, next) => {
  if (!ORIGIN_SECRET || req.path === '/api/health') return next();
  if (timingSafeEqual(digest(req.get('x-origin-secret') || ''), digest(ORIGIN_SECRET))) return next();
  res.status(403).json({ error: 'Доступ лише через сайт ReportGen' });
});
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors({ origin: process.env.FRONTEND_URL || 'http://localhost:5173', credentials: true }));
// 1 МБ — 40 блоків по 4000 символів кирилицею; 5 МБ — HTML із DOCX із вбудованими зображеннями.
const jsonDefault = express.json({ limit: '300kb' }),
  jsonContent = express.json({ limit: '5mb' }),
  jsonTemplate = express.json({ limit: '1mb' });
const CONTENT_ROUTE = /^\/api\/templates\/[^/]+\/content$/,
  DRAFT_ROUTE = /^\/api\/templates\/draft-(pdf-)?preview$/,
  TEMPLATE_ROUTE = /^\/api\/templates\/[^/]+$/;
// Великі тіла розбираються лише після авторизації та перевірки частоти запитів.
const lateBody = req =>
  (req.method === 'POST' && (req.path === '/api/templates' || DRAFT_ROUTE.test(req.path))) ||
  (req.method === 'PUT' && (CONTENT_ROUTE.test(req.path) || TEMPLATE_ROUTE.test(req.path)));
app.use((req, res, next) => (lateBody(req) ? next() : jsonDefault(req, res, next)));
app.use(cookieParser());
app.use(
  '/api/auth',
  rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 50,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Забагато спроб входу або реєстрації. Спробуйте пізніше.' },
  }),
);
app.use((req, res, next) => {
  if (
    ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) &&
    req.headers.origin &&
    req.headers.origin !== (process.env.FRONTEND_URL || 'http://localhost:5173')
  )
    return res.status(403).json({ error: 'Недозволене джерело запиту' });
  next();
});
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const fail = (res, status, error) => res.status(status).json({ error });
// Ліміти частоти на користувача тримаються в пам'яті процесу.
const perMinute = (name, fallback) => {
  const n = Number.parseInt(process.env[name], 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const userRateLimit = (limit, message, { skip } = {}) =>
  rateLimit({
    windowMs: 60 * 1000,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip,
    keyGenerator: req => 'user:' + req.user.id,
    handler: (_req, res, _next, options) => {
      if (!res.getHeader('Retry-After'))
        res.setHeader('Retry-After', String(Math.ceil(options.windowMs / 1000)));
      fail(res, 429, message);
    },
  });
const pdfRateLimit = userRateLimit(
  perMinute('PDF_RATE_LIMIT_PER_MIN', 10),
  'Забагато запитів на формування PDF. Зачекайте хвилину й спробуйте знову.',
);
const previewRateLimit = userRateLimit(
  perMinute('PREVIEW_RATE_LIMIT_PER_MIN', 30),
  'Забагато запитів на попередній перегляд. Зачекайте хвилину й спробуйте знову.',
);
// Нижній регістр — щоб id коректно порівнювався з id із БД.
app.param('id', (req, res, next, id) => {
  if (!isUuid(id)) return fail(res, 400, 'Некоректний ідентифікатор');
  req.params.id = id.toLowerCase();
  next();
});
const COOKIE = 'reportgen_session';
const cookieOptions = {
  httpOnly: true,
  sameSite: 'strict',
  secure: process.env.NODE_ENV === 'production',
  path: '/',
};
function sign(user) {
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32)
    throw new Error('JWT_SECRET must have at least 32 characters');
  return jwt.sign({ sub: user.id, version: user.token_version }, process.env.JWT_SECRET, {
    expiresIn: '8h',
    issuer: 'reportgen',
  });
}
async function auth(req, res, next) {
  const token = req.cookies[COOKIE];
  if (!token) return fail(res, 401, 'Потрібна авторизація');
  let parsed;
  try {
    parsed = jwt.verify(token, process.env.JWT_SECRET, { issuer: 'reportgen' });
  } catch {
    return fail(res, 401, 'Сеанс закінчився або недійсний');
  }
  // Збій БД не означає недійсну сесію — віддаємо його загальному обробнику (503).
  let found;
  try {
    // email_verified читаємо лише з увімкненим прапорцем: тоді міграцію 006 перевірено під час запуску.
    const columns =
      'id,email,role,is_blocked,token_version' + (verificationRequired() ? ',email_verified' : '');
    found = await query(`SELECT ${columns} FROM users WHERE id=$1`, [parsed.sub]);
  } catch (err) {
    return next(err);
  }
  const user = found.rows[0];
  // Сесію непідтверджений користувач міг отримати, поки прапорець був вимкнений.
  if (!user || user.is_blocked || user.token_version !== parsed.version || user.email_verified === false)
    return fail(res, 401, 'Сеанс недійсний');
  req.user = user;
  next();
}
function admin(req, res, next) {
  return req.user.role === 'admin' ? next() : fail(res, 403, 'Недостатньо прав');
}
function validEmail(email) {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 255;
}
// Те саме значення в seed.js. Фіктивний хеш для входу обчислюється один раз із тією ж складністю.
const BCRYPT_ROUNDS = 12,
  PASSWORD_MAX_BYTES = 72;
let dummyHash;
const missingUserHash = () => (dummyHash ??= bcrypt.hash(randomBytes(16).toString('hex'), BCRYPT_ROUNDS));
function currentUser(row) {
  return { id: row.id, email: row.email, role: row.role, is_blocked: row.is_blocked };
}
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 3 * 1024 * 1024, files: 1 } });
// Будь-яка помилка multipart вважається помилкою клієнта.
const uploadSingleFile = (req, res, next) =>
  upload.single('file')(req, res, err => {
    if (!err) return next();
    return fail(
      res,
      400,
      err instanceof multer.MulterError
        ? 'Завеликий файл або неправильне завантаження'
        : 'Некоректний формат завантаження',
    );
  });
app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));
app.post(
  '/api/auth/register',
  wrap(async (req, res) => {
    const email = String(req.body.email || '')
        .trim()
        .toLowerCase(),
      password = req.body.password;
    if (!validEmail(email) || typeof password !== 'string' || password.length < 8)
      return fail(res, 400, 'Вкажіть коректний email і пароль від 8 символів');
    // bcrypt враховує лише перші 72 байти, тому довший пароль відхиляємо, а не обрізаємо непомітно.
    // Те саме правило — у client/src/passwordRules.js.
    if (Buffer.byteLength(password, 'utf8') > PASSWORD_MAX_BYTES)
      return fail(
        res,
        400,
        'Пароль задовгий: не більше 72 байт (72 латинські літери чи цифри або 36 символів кирилицею)',
      );
    const hash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    if (verificationRequired()) return registerUnverified(res, email, hash);
    try {
      const { rows } = await query(
        'INSERT INTO users(email,password_hash) VALUES($1,$2) RETURNING id,email,role,is_blocked,token_version',
        [email, hash],
      );
      res.cookie(COOKIE, sign(rows[0]), { ...cookieOptions, maxAge: 8 * 3600 * 1000 });
      res.status(201).json({ user: currentUser(rows[0]) });
    } catch (e) {
      if (e.code === '23505') return fail(res, 409, 'Ця електронна пошта вже зареєстрована');
      throw e;
    }
  }),
);
app.post(
  '/api/auth/login',
  wrap(async (req, res) => {
    const email = String(req.body.email || '')
        .trim()
        .toLowerCase(),
      password = String(req.body.password || '');
    const {
      rows: [user],
    } = await query('SELECT * FROM users WHERE email=$1', [email]);
    // Порівнюємо з фіктивним хешем, щоб за часом відповіді не можна було визначити, чи існує email.
    const matches = await bcrypt.compare(password, user?.password_hash ?? (await missingUserHash()));
    if (!user || !matches) return fail(res, 401, 'Невірний email або пароль');
    if (user.is_blocked) return fail(res, 403, 'Обліковий запис заблоковано');
    // Без міграції 006 поля email_verified немає — такі облікові записи вважаються підтвердженими.
    if (user.email_verified === false && verificationRequired())
      return res.status(403).json({
        error: 'Спочатку підтвердіть електронну пошту за посиланням із листа',
        code: 'email_not_verified',
      });
    res.cookie(COOKIE, sign(user), { ...cookieOptions, maxAge: 8 * 3600 * 1000 });
    res.json({ user: currentUser(user) });
  }),
);
// Непідтверджену адресу можна зареєструвати повторно, щоб чужа реєстрація не «займала» її назавжди.
// Захопити обліковий запис так не вийде: підтвердження вимагає і лист, і пароль (див. confirmEmail).
async function registerUnverified(res, email, hash) {
  const token = newToken();
  const userId = await withTransaction(async client => {
    const {
      rows: [user],
    } = await client.query(
      `INSERT INTO users(email,password_hash,email_verified) VALUES($1,$2,false)
  ON CONFLICT (email) DO UPDATE SET password_hash=EXCLUDED.password_hash,token_version=users.token_version+1
  WHERE NOT users.email_verified RETURNING id`,
      [email, hash],
    );
    if (!user) throw new HttpError(409, 'Ця електронна пошта вже зареєстрована');
    if (!(await saveToken(user.id, token, client))) throw resendTooSoon();
    return user.id;
  });
  let sent = true;
  try {
    await sendVerificationEmail(email, token);
  } catch (err) {
    console.error('Лист підтвердження не надіслано:', err.message);
    await markUnsent(userId);
    sent = false;
  }
  res.status(201).json({ verification: { email, sent } });
}
function resendTooSoon() {
  const err = new HttpError(429, 'Лист уже надіслано нещодавно. Перевірте пошту або спробуйте пізніше');
  err.retryAfter = RESEND_COOLDOWN_SEC;
  return err;
}
// Окремо від загального ліміту /api/auth: обмежує кількість листів з однієї IP-адреси.
const resendLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Забагато запитів на повторне надсилання. Спробуйте пізніше.' },
});
const VERIFY_ERRORS = {
  expired: [410, 'Термін дії посилання минув. Надішліть новий лист підтвердження'],
  invalid: [400, 'Посилання недійсне або вже використане'],
  wrong_password: [
    401,
    'Неправильний пароль. Якщо ви не пам’ятаєте пароль або не реєструвалися, зареєструйтеся з цією адресою ще раз',
  ],
};
app.post(
  '/api/auth/verify-email',
  wrap(async (req, res) => {
    if (!verificationRequired()) return fail(res, 404, 'Маршрут не знайдено');
    const result = await confirmEmail(req.body.token, req.body.password);
    if (result === 'ok') return res.json({ ok: true });
    const [status, error] = VERIFY_ERRORS[result];
    res.status(status).json({ error, code: result });
  }),
);
// Відповідь однакова для будь-якої адреси, а лист надсилається без очікування,
// щоб ні текстом, ні часом відповіді не розкрити, чи зареєстрована пошта.
app.post(
  '/api/auth/resend-verification',
  resendLimit,
  wrap(async (req, res) => {
    if (!verificationRequired()) return fail(res, 404, 'Маршрут не знайдено');
    const email = String(req.body.email || '')
      .trim()
      .toLowerCase();
    if (!validEmail(email)) return fail(res, 400, 'Вкажіть коректну електронну пошту');
    const {
      rows: [user],
    } = await query('SELECT id FROM users WHERE email=$1 AND NOT email_verified', [email]);
    const token = newToken();
    if (user && (await saveToken(user.id, token)))
      sendVerificationEmail(email, token).catch(err => {
        console.error('Лист підтвердження не надіслано:', err.message);
        return markUnsent(user.id).catch(() => {});
      });
    res.json({ ok: true, retry_after: RESEND_COOLDOWN_SEC });
  }),
);
app.post(
  '/api/auth/logout',
  auth,
  wrap(async (req, res) => {
    await query('UPDATE users SET token_version=token_version+1 WHERE id=$1', [req.user.id]);
    res.clearCookie(COOKIE, cookieOptions);
    res.json({ ok: true });
  }),
);
app.get('/api/me', auth, (req, res) => res.json({ user: currentUser(req.user) }));
app.delete(
  '/api/me',
  auth,
  wrap(async (req, res) => {
    if (typeof req.body.password !== 'string') return fail(res, 400, 'Підтвердіть пароль');
    const { rows } = await query('SELECT password_hash FROM users WHERE id=$1', [req.user.id]);
    if (!rows.length || !(await bcrypt.compare(req.body.password, rows[0].password_hash)))
      return fail(res, 403, 'Невірний пароль');
    await requireAccountDeletion();
    const summary = await withAdminGuard(
      client => deleteAccountData(client, req.user.id),
      'Не можна видалити останнього активного адміністратора. Спочатку призначте іншого адміністратора.',
    );
    res.clearCookie(COOKIE, cookieOptions);
    res.json({ ok: true, ...summary });
  }),
);
app.get(
  '/api/users',
  auth,
  admin,
  wrap(async (_req, res) => {
    const { rows } = await query(
      'SELECT id,email,role,is_blocked,created_at FROM users ORDER BY created_at DESC LIMIT 200',
    );
    res.json({ users: rows });
  }),
);
app.patch(
  '/api/users/:id',
  auth,
  admin,
  wrap(async (req, res) => {
    const { role, is_blocked } = req.body;
    if (role === undefined && is_blocked === undefined)
      return fail(res, 400, 'Вкажіть роль або статус блокування');
    if (!['admin', 'user', undefined].includes(role) || ![true, false, undefined].includes(is_blocked))
      return fail(res, 400, 'Недопустимі параметри');
    if (req.params.id === req.user.id && (role === 'user' || is_blocked === true))
      return fail(res, 400, 'Не можна заблокувати себе або зняти власну роль адміністратора');
    const user = await withAdminGuard(async client => {
      await assertActingAdmin(client, req.user.id);
      const { rows } = await client.query(
        'UPDATE users SET role=COALESCE($2,role),is_blocked=COALESCE($3,is_blocked),token_version=token_version+1 WHERE id=$1 RETURNING id,email,role,is_blocked',
        [req.params.id, role ?? null, is_blocked ?? null],
      );
      if (!rows.length) throw new HttpError(404, 'Користувача не знайдено');
      return rows[0];
    }, 'Операцію відхилено: у системі має лишитися щонайменше один активний адміністратор');
    res.json({ user });
  }),
);
app.get(
  '/api/templates',
  auth,
  wrap(async (req, res) => {
    const { rows } = await query(
      "SELECT id,name,description,owner_id,source_type,variables,is_published,created_at,updated_at FROM templates t WHERE (is_published OR owner_id=$1 OR $2='admin')" +
        (await activeTemplateFilter('t')) +
        ' ORDER BY updated_at DESC LIMIT 200',
      [req.user.id, req.user.role],
    );
    res.json({ templates: rows });
  }),
);
// Адміністратор бачить і архівний шаблон, але генерувати з нього не можна.
app.get(
  '/api/templates/:id',
  auth,
  wrap(async (req, res) => {
    const t = await getTemplate(req.params.id, req.user, { includeArchived: true });
    if (!t) return fail(res, 404, 'Шаблон не знайдено');
    // Email автора бачать лише власник і адміністратор.
    if (req.user.role !== 'admin' && t.owner_id !== req.user.id) delete t.owner_email;
    res.json({ template: t });
  }),
);
app.post(
  '/api/templates',
  auth,
  jsonTemplate,
  wrap(async (req, res) => {
    const { name, description = '', blocks = [], is_published = false } = req.body || {};
    if (
      typeof name !== 'string' ||
      !name.trim() ||
      name.length > 180 ||
      typeof description !== 'string' ||
      description.length > 2000
    )
      return fail(res, 400, 'Невірна назва або опис');
    validateBlocks(blocks);
    const html = blocksToHtml(blocks);
    const variables = extractVariables(html);
    const pub = req.user.role === 'admin' && is_published === true;
    const { rows } = await query(
      `INSERT INTO templates(name,description,owner_id,source_type,content_html,blocks,variables,is_published) VALUES($1,$2,$3,'builder',$4,$5,$6,$7) RETURNING *`,
      [name.trim(), description, req.user.id, html, JSON.stringify(blocks), JSON.stringify(variables), pub],
    );
    res.status(201).json({ template: rows[0] });
  }),
);
async function convertUploadedFile(file) {
  const ext = file.originalname.toLowerCase().split('.').pop();
  let html;
  if (ext === 'html' || ext === 'htm') html = file.buffer.toString('utf8');
  else if (ext === 'docx') {
    try {
      html = await docxToHtml(file.buffer);
    } catch {
      throw new HttpError(400, 'Не вдалося прочитати DOCX-файл: файл пошкоджений або має інший формат');
    }
  } else throw new HttpError(400, 'Підтримуються лише .docx та .html');
  html = sanitizeTemplateHtml(html);
  if (!html.trim()) throw new HttpError(400, 'Файл не містить тексту');
  return { html, sourceType: ext === 'docx' ? 'docx' : 'html' };
}
app.post(
  '/api/templates/upload',
  auth,
  admin,
  uploadSingleFile,
  wrap(async (req, res) => {
    const file = req.file,
      name = String(req.body.name || file?.originalname || '')
        .trim()
        .slice(0, 180);
    if (!file || !name) return fail(res, 400, 'Оберіть файл і введіть назву');
    const { html, sourceType } = await convertUploadedFile(file);
    const vars = extractVariables(html);
    const { rows } = await query(
      'INSERT INTO templates(name,description,owner_id,source_type,content_html,variables,is_published) VALUES($1,$2,$3,$4,$5,$6,false) RETURNING *',
      [name, 'Імпортований шаблон', req.user.id, sourceType, html, JSON.stringify(vars)],
    );
    res.status(201).json({ template: rows[0] });
  }),
);
app.put(
  '/api/templates/:id',
  auth,
  jsonTemplate,
  wrap(async (req, res) => {
    const old = await getTemplate(req.params.id, req.user);
    if (!old) return fail(res, 404, 'Шаблон не знайдено');
    if (old.owner_id !== req.user.id && req.user.role !== 'admin')
      return fail(res, 403, 'Немає доступу до редагування');
    const name = typeof req.body.name === 'string' ? req.body.name.trim() : old.name;
    if (!name || name.length > 180) return fail(res, 400, 'Невірна назва');
    let html = old.content_html,
      blocks = old.blocks,
      source = old.source_type;
    if (req.body.blocks !== undefined) {
      validateBlocks(req.body.blocks);
      blocks = req.body.blocks;
      html = blocksToHtml(blocks);
      source = 'builder';
    }
    // Налаштування тегів, яких уже немає у вмісті, відкидаємо.
    const settings =
      Object.hasOwn(old, 'parameter_settings') && html !== old.content_html
        ? retainSettingsFor(html, old.parameter_settings || {})
        : null;
    const pub =
      req.user.role === 'admin' && typeof req.body.is_published === 'boolean'
        ? req.body.is_published
        : old.is_published;
    const { rows } = await query(
      `UPDATE templates SET name=$2,description=$3,content_html=$4,blocks=$5,source_type=$6,variables=$7,is_published=$8,updated_at=now()${settings ? ',parameter_settings=$9' : ''} WHERE id=$1 RETURNING *`,
      [
        old.id,
        name,
        typeof req.body.description === 'string' ? req.body.description.slice(0, 2000) : old.description,
        html,
        JSON.stringify(blocks),
        source,
        JSON.stringify(extractVariables(html)),
        pub,
        ...(settings ? [JSON.stringify(settings)] : []),
      ],
    );
    res.json({ template: rows[0] });
  }),
);
// Показується в підтвердженні архівування.
async function templateUsage(id) {
  const { rows } = await query(
    `SELECT
  (SELECT count(*)::int FROM subscriptions WHERE template_id=$1) AS subscriptions,
  (SELECT count(*)::int FROM subscriptions WHERE template_id=$1 AND active) AS active_subscriptions,
  (SELECT count(DISTINCT user_id)::int FROM subscriptions WHERE template_id=$1 AND active) AS subscribers,
  (SELECT count(*)::int FROM reports WHERE template_id=$1) AS reports`,
    [id],
  );
  return rows[0];
}
app.get(
  '/api/admin/templates',
  auth,
  admin,
  wrap(async (_req, res) => {
    const archive = await archiveSupported();
    const { rows } =
      await query(`SELECT t.id,t.name,t.description,t.source_type,t.variables,t.is_published,t.created_at,t.updated_at,t.owner_id,u.email AS owner_email,
  ${archive ? 't.deleted_at' : 'NULL::timestamptz AS deleted_at'},
  (SELECT count(*)::int FROM subscriptions s WHERE s.template_id=t.id) AS subscriptions,
  (SELECT count(*)::int FROM subscriptions s WHERE s.template_id=t.id AND s.active) AS active_subscriptions,
  (SELECT count(*)::int FROM reports r WHERE r.template_id=t.id) AS reports
  FROM templates t LEFT JOIN users u ON u.id=t.owner_id ORDER BY t.updated_at DESC LIMIT 500`);
    res.json({ templates: rows, archive_supported: archive });
  }),
);
app.get(
  '/api/templates/:id/usage',
  auth,
  wrap(async (req, res) => {
    const t = await getTemplate(req.params.id, req.user, { includeArchived: true });
    if (!t) return fail(res, 404, 'Шаблон не знайдено');
    if (t.owner_id !== req.user.id && req.user.role !== 'admin') return fail(res, 403, 'Немає доступу');
    res.json({ usage: await templateUsage(t.id) });
  }),
);
// Видалення лише архівує шаблон: підписки призупиняються, історія звітів зберігає зв'язок.
app.delete(
  '/api/templates/:id',
  auth,
  wrap(async (req, res) => {
    const t = await getTemplate(req.params.id, req.user);
    if (!t) return fail(res, 404, 'Шаблон не знайдено');
    if (t.owner_id !== req.user.id && req.user.role !== 'admin')
      return fail(res, 403, 'Немає прав на видалення цього шаблону');
    if (req.user.role !== 'admin' && t.is_published)
      return fail(res, 403, 'Опублікований шаблон може видалити лише адміністратор');
    await requireArchive();
    const result = await withTransaction(async client => {
      const archived = await client.query(
        'UPDATE templates SET deleted_at=now(),deleted_by=$2,is_published=false,updated_at=now() WHERE id=$1 AND deleted_at IS NULL RETURNING id',
        [t.id, req.user.id],
      );
      if (!archived.rowCount) throw new HttpError(404, 'Шаблон не знайдено');
      const paused = await client.query(
        'UPDATE subscriptions SET active=false WHERE template_id=$1 AND active RETURNING id',
        [t.id],
      );
      return { paused_subscriptions: paused.rowCount };
    });
    res.json({ ok: true, archived: true, ...result });
  }),
);
// Після відновлення шаблон не опублікований, а підписки лишаються призупиненими.
app.post(
  '/api/templates/:id/restore',
  auth,
  admin,
  wrap(async (req, res) => {
    await requireArchive();
    const t = await getTemplate(req.params.id, req.user, { includeArchived: true });
    if (!t) return fail(res, 404, 'Шаблон не знайдено');
    if (!t.deleted_at) return fail(res, 409, 'Шаблон не перебуває в архіві');
    const { rows } = await query(
      'UPDATE templates SET deleted_at=NULL,deleted_by=NULL,updated_at=now() WHERE id=$1 RETURNING *',
      [t.id],
    );
    res.json({ template: rows[0], usage: await templateUsage(t.id) });
  }),
);
// Оригінальний DOCX не зберігається, тому редагується перетворений HTML.
app.put(
  '/api/templates/:id/content',
  auth,
  jsonContent,
  wrap(async (req, res) => {
    const t = await getTemplate(req.params.id, req.user);
    if (!t) return fail(res, 404, 'Шаблон не знайдено');
    if (t.owner_id !== req.user.id && req.user.role !== 'admin')
      return fail(res, 403, 'Немає доступу до редагування');
    if (t.source_type === 'builder') return fail(res, 400, 'Шаблон конструктора редагується в конструкторі');
    const raw = req.body?.content_html;
    if (typeof raw !== 'string' || raw.length > 5 * 1024 * 1024)
      return fail(res, 400, 'Очікується HTML-вміст шаблону (до 5 МБ)');
    const html = sanitizeTemplateHtml(raw);
    if (!html.trim()) return fail(res, 400, 'Шаблон не містить тексту після очищення');
    const settings = retainSettingsFor(html, t.parameter_settings);
    res.json({ template: await updateContent(t.id, html, t.source_type, settings) });
  }),
);
app.post(
  '/api/templates/:id/upload',
  auth,
  admin,
  uploadSingleFile,
  wrap(async (req, res) => {
    const t = await getTemplate(req.params.id, req.user);
    if (!t) return fail(res, 404, 'Шаблон не знайдено');
    if (t.source_type === 'builder') return fail(res, 400, 'Шаблон конструктора редагується в конструкторі');
    if (!req.file) return fail(res, 400, 'Оберіть файл DOCX або HTML');
    const { html, sourceType } = await convertUploadedFile(req.file);
    res.json({
      template: await updateContent(t.id, html, sourceType, retainSettingsFor(html, t.parameter_settings)),
    });
  }),
);
async function updateContent(id, html, sourceType, settings) {
  const { rows } = await query(
    'UPDATE templates SET content_html=$2,source_type=$3,variables=$4,parameter_settings=$5,updated_at=now() WHERE id=$1 RETURNING *',
    [id, html, sourceType, JSON.stringify(extractVariables(html)), JSON.stringify(settings)],
  );
  return rows[0];
}
// Чернетка нічого не пише в БД і будується тим самим шляхом, що й збережений шаблон.
// Без template_id — новий шаблон конструктора, інакше — зміни наявного (blocks або content_html).
async function draftTemplate(req) {
  const body = req.body || {};
  const { template_id, blocks, content_html } = body;
  if (body.name !== undefined && (typeof body.name !== 'string' || body.name.length > 180))
    throw new ValidationError('Назва шаблону — текст до 180 символів', 'name');
  if ((blocks === undefined) === (content_html === undefined))
    throw new ValidationError('Очікується вміст чернетки: blocks або content_html');
  let base = null;
  if (template_id !== undefined && template_id !== null) {
    if (!isUuid(template_id)) throw new ValidationError('Некоректний ідентифікатор шаблону');
    base = await getTemplate(String(template_id).toLowerCase(), req.user);
    if (!base) throw new HttpError(404, 'Шаблон не знайдено');
    if (base.owner_id !== req.user.id && req.user.role !== 'admin')
      throw new HttpError(403, 'Немає доступу до редагування');
  }
  let html;
  if (blocks !== undefined) {
    if (base && base.source_type !== 'builder')
      throw new ValidationError('Імпортований шаблон редагується як HTML');
    validateBlocks(blocks);
    html = blocksToHtml(blocks);
  } else {
    if (!base) throw new ValidationError('Перегляд HTML доступний лише для наявного імпортованого шаблону');
    if (base.source_type === 'builder')
      throw new ValidationError('Шаблон конструктора редагується в конструкторі');
    if (typeof content_html !== 'string' || content_html.length > 5 * 1024 * 1024)
      throw new ValidationError('Очікується HTML-вміст шаблону (до 5 МБ)');
    html = sanitizeTemplateHtml(content_html);
    if (!html.trim()) throw new ValidationError('Шаблон не містить тексту після очищення');
  }
  const name = (typeof body.name === 'string' && body.name.trim()) || base?.name || 'Новий шаблон звіту';
  const parameter_settings = base ? retainSettingsFor(html, base.parameter_settings || {}) : {};
  return { id: base?.id || null, name, content_html: html, parameter_settings };
}
const draftPreviewRateLimit = userRateLimit(
  perMinute('DRAFT_PREVIEW_RATE_LIMIT_PER_MIN', 120),
  'Забагато запитів на попередній перегляд. Перегляд оновиться автоматично за кілька секунд.',
);
const htmlDraftRateLimit = userRateLimit(
  perMinute('DRAFT_HTML_PREVIEW_RATE_LIMIT_PER_MIN', 20),
  'Забагато запитів на перегляд HTML. Перегляд оновиться автоматично трохи згодом.',
  { skip: req => req.body?.content_html === undefined },
);
app.post(
  '/api/templates/draft-preview',
  auth,
  draftPreviewRateLimit,
  jsonContent,
  htmlDraftRateLimit,
  wrap(async (req, res) => {
    const t = await draftTemplate(req);
    const { html, meta } = await buildReport(t, req.user, req.body?.parameters || {}, {
      preview: true,
      placeholders: true,
    });
    res.setHeader('Cache-Control', 'no-store');
    res.json({ html, meta });
  }),
);
// Ліміт частоти спільний із /pdf.
app.post(
  '/api/templates/draft-pdf-preview',
  auth,
  pdfRateLimit,
  jsonContent,
  htmlDraftRateLimit,
  wrap(async (req, res) => {
    const t = await draftTemplate(req);
    const pdf = await toPdf(
      (await buildReport(t, req.user, req.body?.parameters || {}, { placeholders: true })).html,
    );
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="draft-preview.pdf"');
    res.setHeader('Cache-Control', 'no-store');
    res.end(pdf);
  }),
);
app.post(
  '/api/templates/:id/preview',
  auth,
  previewRateLimit,
  wrap(async (req, res) => {
    const t = await getTemplate(req.params.id, req.user);
    if (!t) return fail(res, 404, 'Шаблон не знайдено');
    // meta повідомляє, що таблицю обрізано до REPORT_ROW_LIMIT рядків.
    const { html, meta } = await buildReport(t, req.user, req.body?.parameters || {}, { preview: true });
    res.json({ html, meta });
  }),
);
app.post(
  '/api/templates/:id/pdf',
  auth,
  pdfRateLimit,
  wrap(async (req, res) => {
    const t = await getTemplate(req.params.id, req.user);
    if (!t) return fail(res, 404, 'Шаблон не знайдено');
    const report = await buildReport(t, req.user, req.body?.parameters || {});
    const pdf = await toPdf(report.html);
    const filename = `report-${new Date().toISOString().slice(0, 10)}.pdf`;
    await query('INSERT INTO reports(user_id,template_id,filename,parameters) VALUES($1,$2,$3,$4)', [
      req.user.id,
      t.id,
      filename,
      JSON.stringify(report.parameters),
    ]);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.end(pdf);
  }),
);
// PDF для перегляду в панелі, без запису в історію.
app.post(
  '/api/templates/:id/pdf-preview',
  auth,
  pdfRateLimit,
  wrap(async (req, res) => {
    const t = await getTemplate(req.params.id, req.user);
    if (!t) return fail(res, 404, 'Шаблон не знайдено');
    const pdf = await toPdf((await buildReport(t, req.user, req.body?.parameters || {})).html);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="preview.pdf"');
    res.setHeader('Cache-Control', 'no-store');
    res.end(pdf);
  }),
);
app.get(
  '/api/reports',
  auth,
  wrap(async (req, res) => {
    const { rows } = await query(
      'SELECT r.id,r.filename,r.created_at,t.name AS template_name,' +
        ((await archiveSupported()) ? 't.deleted_at IS NOT NULL' : 'false') +
        ' AS template_archived FROM reports r LEFT JOIN templates t ON t.id=r.template_id WHERE r.user_id=$1 ORDER BY r.created_at DESC LIMIT 50',
      [req.user.id],
    );
    res.json({ reports: rows });
  }),
);
app.get(
  '/api/departments',
  auth,
  wrap(async (_req, res) => {
    res.json({ departments: await sourceValues('departments') });
  }),
);
// Адміністратор додатково бачить приховані поля, системні теги й поля циклів.
app.get(
  '/api/templates/:id/parameters',
  auth,
  wrap(async (req, res) => {
    const t = await getTemplate(req.params.id, req.user);
    if (!t) return fail(res, 404, 'Шаблон не знайдено');
    res.json(await describeParameters(t, { admin: req.user.role === 'admin' }));
  }),
);
app.put(
  '/api/templates/:id/parameters',
  auth,
  admin,
  wrap(async (req, res) => {
    const t = await getTemplate(req.params.id, req.user);
    if (!t) return fail(res, 404, 'Шаблон не знайдено');
    const settings = validateSettings(t, req.body);
    try {
      await query('UPDATE templates SET parameter_settings=$2,updated_at=now() WHERE id=$1', [
        t.id,
        JSON.stringify(settings),
      ]);
    } catch (err) {
      if (err?.code === '42703')
        return fail(res, 503, 'Налаштування змінних недоступні: застосуйте міграцію БД (npm run db:migrate)');
      throw err;
    }
    res.json(await describeParameters({ ...t, parameter_settings: settings }, { admin: true }));
  }),
);
const SUBSCRIPTION_COLUMNS =
  's.id,s.user_id,s.template_id,s.frequency,s.send_at,s.parameters,s.active,s.created_at,s.last_run_key';
async function subscriptionView(row, viewer, now = new Date()) {
  const { content_html, parameter_settings, last_run_key, ...view } = row;
  view.send_at = String(row.send_at).trim();
  view.next_run_at = row.active
    ? row.next_run_at || initialRun({ ...row, send_at: view.send_at, last_run_key }, now)
    : null;
  view.retrying = Boolean(row.active && row.retry_attempt > 0);
  view.attention = await attentionFor(
    row,
    row.template_archived ? null : { content_html, parameter_settings },
  );
  if (viewer) view.own = row.user_id === viewer.id;
  return view;
}
// Колонка з'являється в міграції 002.
async function templateSettingsColumn() {
  const r = await query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='templates' AND column_name='parameter_settings'",
  );
  return r.rowCount ? 't.parameter_settings' : "'{}'::jsonb";
}
async function listSubscriptions(where, params, viewer) {
  const schedule = await scheduleSupported(),
    archive = await archiveSupported();
  const extra = schedule
    ? ',s.day_of_week,s.day_of_month,s.report_period,s.next_run_at,s.retry_attempt'
    : ",CASE WHEN s.frequency='weekly' THEN 1 END AS day_of_week,NULL::smallint AS day_of_month,'fixed' AS report_period,NULL::timestamptz AS next_run_at,0 AS retry_attempt";
  const settings = await templateSettingsColumn();
  const { rows } = await query(
    `SELECT ${SUBSCRIPTION_COLUMNS}${extra},u.email,t.name AS template_name,t.is_published AS template_published,
  ${archive ? 't.deleted_at IS NOT NULL' : 'false'} AS template_archived,t.content_html,${settings} AS parameter_settings,
  l.status AS last_status,l.details AS last_details,l.created_at AS last_run_at
  FROM subscriptions s JOIN users u ON u.id=s.user_id JOIN templates t ON t.id=s.template_id
  LEFT JOIN LATERAL (SELECT status,details,created_at FROM mail_logs WHERE subscription_id=s.id ORDER BY created_at DESC LIMIT 1) l ON true
  WHERE ${where} ORDER BY s.created_at DESC LIMIT 300`,
    params,
  );
  return Promise.all(rows.map(r => subscriptionView(r, viewer)));
}
app.get(
  '/api/subscriptions',
  auth,
  wrap(async (req, res) => {
    const subscriptions = await listSubscriptions(
      "s.user_id=$1 OR $2='admin'",
      [req.user.id, req.user.role],
      req.user,
    );
    res.json({
      subscriptions,
      schedule_supported: await scheduleSupported(),
      limit: MAX_SUBSCRIPTIONS,
      own_count: subscriptions.filter(s => s.own).length,
    });
  }),
);
app.post(
  '/api/subscriptions',
  auth,
  wrap(async (req, res) => {
    const { template_id } = req.body || {};
    if (!isUuid(template_id)) return fail(res, 400, 'Оберіть шаблон для розсилки');
    const supported = await scheduleSupported();
    const schedule = parseSchedule(req.body, {}, { supported });
    const t = await getTemplate(template_id, req.user);
    if (!t || !t.is_published) return fail(res, 400, 'Підписатися можна лише на опублікований шаблон');
    const params = await resolveSubscriptionParameters(t, req.body.parameters, schedule);
    const columns = supported
      ? 'user_id,template_id,frequency,send_at,parameters,day_of_week,day_of_month,report_period'
      : 'user_id,template_id,frequency,send_at,parameters';
    const values = supported ? '$1,t.id,$3,$4,$5,$6,$7,$8' : '$1,t.id,$3,$4,$5';
    const args = [req.user.id, t.id, schedule.frequency, schedule.send_at, JSON.stringify(params)];
    if (supported) args.push(schedule.day_of_week, schedule.day_of_month, schedule.report_period);
    const archiveFilter = await activeTemplateFilter('t');
    const id = await withTransaction(async client => {
      // Блокування на користувача, щоб паралельні запити не обійшли ліміт підписок.
      await client.query('SELECT pg_advisory_xact_lock(720503,hashtext($1::text))', [req.user.id]);
      const {
        rows: [c],
      } = await client.query('SELECT count(*)::int AS n FROM subscriptions WHERE user_id=$1', [req.user.id]);
      if (c.n >= MAX_SUBSCRIPTIONS)
        throw new HttpError(
          409,
          `Досягнуто ліміту: не більше ${MAX_SUBSCRIPTIONS} підписок (разом із призупиненими). Видаліть непотрібні підписки, щоб створити нову`,
        );
      // FOR SHARE чекає на паралельне архівування шаблону.
      const { rows } = await client.query(
        `INSERT INTO subscriptions(${columns}) SELECT ${values} FROM templates t WHERE t.id=$2 AND t.is_published${archiveFilter} FOR SHARE OF t RETURNING id`,
        args,
      );
      if (!rows.length) throw new HttpError(409, 'Шаблон став недоступним для підписки. Оновіть сторінку');
      return rows[0].id;
    });
    const [subscription] = await listSubscriptions('s.id=$1', [id], req.user);
    wakeScheduler();
    res.status(201).json({ subscription });
  }),
);
const EDIT_FIELDS = ['frequency', 'send_at', 'day_of_week', 'day_of_month', 'report_period', 'parameters'];
app.patch(
  '/api/subscriptions/:id',
  auth,
  wrap(async (req, res) => {
    if (!isUuid(req.params.id)) return fail(res, 400, 'Некоректний ідентифікатор підписки');
    const body = req.body || {};
    const editing = EDIT_FIELDS.some(k => body[k] !== undefined);
    if (body.active !== undefined && typeof body.active !== 'boolean')
      return fail(res, 400, 'Поле active має бути true або false');
    if (!editing && body.active === undefined)
      return fail(res, 400, 'Очікується поле active або нові налаштування розсилки');
    const supported = await scheduleSupported();
    if (editing) requireSchedule(supported);
    const archive = await archiveSupported();
    const id = await withTransaction(async client => {
      // Паралельні зміни, видалення й запуск планувальником виконуються по черзі.
      const {
        rows: [s],
      } = await client.query(
        `SELECT s.*,t.is_published${archive ? ',t.deleted_at' : ''} FROM subscriptions s JOIN templates t ON t.id=s.template_id WHERE s.id=$1 AND (s.user_id=$2 OR $3='admin') FOR UPDATE OF s`,
        [req.params.id, req.user.id, req.user.role],
      );
      if (!s) throw new HttpError(404, 'Підписку не знайдено');
      if (editing && s.user_id !== req.user.id)
        throw new HttpError(403, 'Змінювати налаштування можна лише у власній підписці');
      if ((body.active === true || editing) && s.deleted_at)
        throw new HttpError(409, 'Шаблон перебуває в архіві — розсилку не можна увімкнути чи змінити');
      if (body.active === true && !s.is_published)
        throw new HttpError(
          409,
          'Шаблон не опублікований — розсилку можна буде увімкнути після його повторної публікації',
        );
      const sets = [],
        args = [s.id];
      const set = (col, val) => {
        args.push(val);
        sets.push(`${col}=$${args.length}`);
      };
      if (body.active !== undefined) set('active', body.active);
      // Шаблон перевіряємо з правами власника, навіть коли змінює адміністратор.
      const owner = { id: s.user_id, role: 'user' };
      if (editing) {
        const schedule = parseSchedule(body, { ...s, send_at: String(s.send_at).trim() }, { supported });
        const t = await getTemplate(s.template_id, owner);
        if (!t || !t.is_published)
          throw new HttpError(
            409,
            'Шаблон зараз не опублікований — налаштування можна змінити після його повторної публікації',
          );
        const params = await resolveSubscriptionParameters(
          t,
          body.parameters !== undefined ? body.parameters : s.parameters,
          schedule,
        );
        for (const [k, v] of Object.entries(schedule)) set(k, v);
        set('parameters', JSON.stringify(params));
      } else if (body.active === true) {
        // Налаштування мають бути сумісні з поточною версією шаблону.
        const t = await getTemplate(s.template_id, owner);
        if (t)
          try {
            await runParameters(t, s, initialRun({ ...s, send_at: String(s.send_at).trim() }, new Date()));
          } catch (err) {
            if (err instanceof ValidationError)
              throw new HttpError(
                409,
                `Налаштування потребують уваги: ${err.message}. Змініть підписку, щоб відновити розсилку`,
              );
            throw err;
          }
      }
      // Наступний запуск рахується від поточного моменту, пропущені слоти не надолужуються.
      if (supported) {
        sets.push('next_run_at=NULL', 'retry_slot=NULL', 'retry_attempt=0');
      }
      await client.query(`UPDATE subscriptions SET ${sets.join(',')} WHERE id=$1`, args);
      return s.id;
    });
    const [subscription] = await listSubscriptions('s.id=$1', [id], req.user);
    wakeScheduler();
    res.json({ subscription });
  }),
);
// Журнал видаляємо разом із підпискою: у помилках SMTP може бути email користувача.
app.delete(
  '/api/subscriptions/:id',
  auth,
  wrap(async (req, res) => {
    if (!isUuid(req.params.id)) return fail(res, 400, 'Некоректний ідентифікатор підписки');
    const result = await withTransaction(async client => {
      const {
        rows: [s],
      } = await client.query('SELECT id FROM subscriptions WHERE id=$1 AND user_id=$2 FOR UPDATE', [
        req.params.id,
        req.user.id,
      ]);
      if (!s) throw new HttpError(404, 'Підписку не знайдено');
      const logs = await client.query('DELETE FROM mail_logs WHERE subscription_id=$1', [s.id]);
      await client.query('DELETE FROM subscriptions WHERE id=$1', [s.id]);
      return { deleted_mail_logs: logs.rowCount };
    });
    wakeScheduler();
    res.json({ ok: true, ...result });
  }),
);
app.get(
  '/api/subscriptions/:id/logs',
  auth,
  wrap(async (req, res) => {
    if (!isUuid(req.params.id)) return fail(res, 400, 'Некоректний ідентифікатор підписки');
    const {
      rows: [s],
    } = await query("SELECT id FROM subscriptions WHERE id=$1 AND (user_id=$2 OR $3='admin')", [
      req.params.id,
      req.user.id,
      req.user.role,
    ]);
    if (!s) return fail(res, 404, 'Підписку не знайдено');
    const { rows } = await query(
      'SELECT id,status,details,created_at FROM mail_logs WHERE subscription_id=$1 ORDER BY created_at DESC LIMIT 20',
      [s.id],
    );
    res.json({ logs: rows });
  }),
);
app.get(
  '/api/admin/mail-logs',
  auth,
  admin,
  wrap(async (_req, res) => {
    const { rows } = await query(
      'SELECT id,subscription_id,status,details,created_at FROM mail_logs ORDER BY created_at DESC LIMIT 100',
    );
    res.json({ logs: rows });
  }),
);
app.use('/api', (_req, res) => fail(res, 404, 'Маршрут не знайдено'));
// Помилки PostgreSQL через некоректні вхідні дані.
const PG_INPUT_ERRORS = new Set(['22P02', '22007', '22008', '22001', '22003']);
// Ознаки недоступної БД: мережеві помилки, класи 08 і 57P, 53300 і тайм-аути пулу pg.
const DB_NETWORK_ERRORS = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  '53300',
]);
const dbUnavailable = err =>
  DB_NETWORK_ERRORS.has(err?.code) ||
  /^(08|57P0)/.test(err?.code || '') ||
  /Connection terminated|timeout exceeded when trying to connect/i.test(err?.message || '');
app.use((err, _req, res, _next) => {
  if (err instanceof HttpError) {
    if (err.retryAfter) res.setHeader('Retry-After', String(err.retryAfter));
    // За field клієнт підсвічує поле форми.
    return err.field
      ? res.status(err.status).json({ error: err.message, field: err.field })
      : fail(res, err.status, err.message);
  }
  if (err instanceof multer.MulterError) return fail(res, 400, 'Завеликий файл або неправильне завантаження');
  // Деталі парсера клієнту не показуємо.
  if (err?.type === 'entity.parse.failed') return fail(res, 400, 'Некоректний формат JSON у тілі запиту');
  if (err?.type === 'entity.too.large') return fail(res, 413, 'Завеликий запит');
  if (err?.type && err.status >= 400 && err.status < 500) return fail(res, 400, 'Некоректний запит');
  if (PG_INPUT_ERRORS.has(err?.code)) return fail(res, 400, 'Некоректні дані запиту');
  if (err?.code === '23503')
    return fail(res, 409, 'Дані змінилися під час виконання запиту. Оновіть сторінку й повторіть дію');
  console.error(err);
  if (dbUnavailable(err)) {
    res.setHeader('Retry-After', '30');
    return fail(res, 503, 'База даних тимчасово недоступна. Повторіть спробу за хвилину');
  }
  return fail(res, 500, 'Внутрішня помилка сервера');
});
export default app;
