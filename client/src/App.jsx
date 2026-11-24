import {
  Activity,
  Archive,
  CalendarClock,
  Grid2X2,
  LayoutTemplate,
  LogOut,
  Menu,
  ShieldCheck,
  Users,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  Link,
  Route,
  Routes,
  matchPath,
  useBlocker,
  useLocation,
  useNavigate,
  useParams,
} from 'react-router';
import {
  SESSION_EXPIRED_MESSAGE,
  api,
  beginSession,
  endSession,
  isCurrentSession,
  onSessionExpired,
  sessionEpoch,
} from './api.js';
import { Auth } from './components/Auth.jsx';
import { Brand, Notifier } from './components/common.jsx';
import { takeVerifyToken } from './components/EmailVerification.jsx';
import { UnsavedConfirm } from './components/draftPreview.jsx';
import { Designer } from './designer/Designer.jsx';
import { Admin } from './pages/Admin.jsx';
import { Catalog } from './pages/Catalog.jsx';
import { GeneratePage } from './pages/GeneratePage.jsx';
import { History } from './pages/History.jsx';
import { NotFound } from './pages/NotFound.jsx';
import { Profile } from './pages/Profile.jsx';
import { Subscriptions } from './subscriptions/Subscriptions.jsx';

const NAV = [
  { path: '/', icon: Grid2X2, label: 'Каталог шаблонів' },
  { path: '/designer', icon: LayoutTemplate, label: 'Конструктор' },
  { path: '/history', icon: Archive, label: 'Історія звітів' },
  { path: '/subscriptions', icon: CalendarClock, label: 'Розсилка' },
  { path: '/admin', icon: Users, label: 'Адміністрування', adminOnly: true },
  { path: '/profile', icon: ShieldCheck, label: 'Мій профіль' },
];
const GENERATE_PATH = '/templates/:id/generate';

// Пункт меню, до якого належить адреса: /designer/:id — конструктор, генерація звіту — каталог.
function sectionOf(pathname) {
  return matchPath(GENERATE_PATH, pathname) ? '/' : '/' + pathname.split('/')[1];
}

// key: окремий екземпляр конструктора для кожного шаблону, тож стан одного не переходить в інший.
function DesignerPage(props) {
  const { id = '' } = useParams();
  return <Designer key={id || 'new'} initialId={id} {...props} />;
}

export function App() {
  const navigate = useNavigate();
  const location = useLocation();
  const [user, setUser] = useState(null),
    [checked, setChecked] = useState(false),
    [templates, setTemplates] = useState([]),
    [notice, setNotice] = useState(null),
    [mobileNav, setMobileNav] = useState(false),
    [pendingNav, setPendingNav] = useState(null),
    [verifyToken, setVerifyToken] = useState(takeVerifyToken);
  // Сторінка з незбереженими змінами реєструє перевірку (useLeaveGuard), і перехід тоді потребує підтвердження.
  const leaveGuard = useRef(null);
  // Блокуються переходи на іншу адресу з будь-якого джерела: меню, посилання, кнопки браузера.
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      currentLocation.pathname !== nextLocation.pathname && Boolean(leaveGuard.current?.()),
  );
  const noticeSeq = useRef(0);
  const showNotice = (text, error = false) => setNotice({ text, error, id: ++noticeSeq.current });
  // Про завершення сесії повідомляє лише обробник нижче, один раз; помилки 401 окремих запитів,
  // зокрема запізнілих або паралельних, не показуємо.
  const notify = (text, error = false) => {
    if (text !== SESSION_EXPIRED_MESSAGE) showNotice(text, error);
  };
  // Застарілу помилку прибираємо після успішної операції без власного повідомлення і при зміні розділу.
  const clearError = () => setNotice(n => (n?.error ? null : n));
  notify.clearError = clearError;
  const closeNotice = id => setNotice(n => (n && n.id === id ? null : n));
  // Кожен перехід (зокрема «Назад»/«Вперед») закриває мобільне меню і прибирає застарілу помилку.
  useEffect(() => {
    setMobileNav(false);
    clearError();
  }, [location.key]);
  // Запізніла відповідь попередньої сесії (інший користувач) стан не змінює.
  async function refresh() {
    const epoch = sessionEpoch();
    try {
      const r = await api('/templates');
      if (isCurrentSession(epoch)) setTemplates(r.templates);
    } catch (e) {
      if (isCurrentSession(epoch)) notify(e.message, true);
    }
  }
  // Сесія починається синхронно, до рендеру сторінок, щоб їхні перші запити вже належали їй.
  function signIn(u) {
    beginSession();
    setUser(u);
  }
  // Локальний вихід: сторінки з незбереженими змінами вже не можуть нічого зберегти.
  const loggingOut = useRef(false);
  // Дані попереднього користувача очищаються, щоб не з'явитися в сесії наступного. Адреса не змінюється:
  // після завершення сесії повторний вхід повертає на ту саму сторінку.
  function signOutLocally() {
    endSession();
    leaveGuard.current = null;
    setPendingNav(null);
    setMobileNav(false);
    setTemplates([]);
    setUser(null);
  }
  // Свідомий вихід (кнопка «Вийти», видалення облікового запису) веде на головну, щоб наступний
  // користувач почав із каталогу, а не з адреси попереднього.
  function leaveWorkspace() {
    signOutLocally();
    navigate('/', { replace: true });
  }
  useEffect(
    () =>
      onSessionExpired(() => {
        signOutLocally();
        if (!loggingOut.current) showNotice(SESSION_EXPIRED_MESSAGE, true);
      }),
    [],
  );
  useEffect(() => {
    api('/me')
      .then(r => {
        signIn(r.user);
        setChecked(true);
      })
      .catch(e => {
        // 401 — просто «не увійшли»; збій сервера чи БД показуємо, щоб не видавати його за вихід.
        if (e.status >= 500) notify(e.message, true);
        setChecked(true);
      });
  }, []);
  useEffect(() => {
    if (user) refresh();
  }, [user]);
  async function signOut() {
    if (leaveGuard.current?.()) {
      setPendingNav(() => () => {
        leaveGuard.current = null;
        signOut();
      });
      return;
    }
    loggingOut.current = true;
    const epoch = sessionEpoch();
    try {
      await api('/auth/logout', { method: 'POST' });
      leaveWorkspace();
    } catch (e) {
      // Сесія вже недійсна: локальний вихід зазвичай уже виконав обробник onSessionExpired,
      // тому тут — лише якщо сесія досі та сама. Інші помилки (500, мережа) показуємо.
      if (e.sessionExpired) {
        if (isCurrentSession(epoch)) signOutLocally();
        navigate('/', { replace: true });
      } else notify(e.message, true);
    } finally {
      loggingOut.current = false;
    }
  }
  if (!checked)
    return (
      <div className="loading-screen">
        <Brand />
        <p>Завантаження…</p>
      </div>
    );
  // Гість на будь-якій адресі бачить форму входу: маршрутів робочого простору для нього немає.
  // Адреса при цьому зберігається, тож після входу відкривається саме запитана сторінка.
  if (!user || verifyToken)
    return (
      <>
        <Auth
          verifyToken={verifyToken}
          onVerified={() => setVerifyToken('')}
          onAuth={u => {
            signIn(u);
            clearError();
          }}
          notify={notify}
        />
        <Notifier message={notice} onClose={closeNotice} />
      </>
    );
  const isAdmin = user.role === 'admin';
  const nav = NAV.filter(n => !n.adminOnly || isAdmin);
  const section = sectionOf(location.pathname);
  const title = matchPath(GENERATE_PATH, location.pathname)
    ? 'Генерація звіту'
    : nav.find(n => n.path === section)?.label || 'Сторінку не знайдено';
  // Підтвердження потрібне і для переходу на іншу адресу (blocker), і для виходу з облікового запису.
  const confirmLeave = pendingNav ?? (blocker.state === 'blocked' ? blocker.proceed : null);
  const setLeaveGuard = fn => {
    leaveGuard.current = fn;
  };
  const designer = (
    <DesignerPage
      user={user}
      templates={templates}
      refresh={refresh}
      notify={notify}
      setLeaveGuard={setLeaveGuard}
    />
  );
  return (
    <div className="app-shell">
      <aside className={'sidebar ' + (mobileNav ? 'sidebar-open' : '')}>
        <div className="sidebar-logo">
          <Link to="/" className="brand-link" aria-label="ReportGen — на головну">
            <Brand />
          </Link>
          <button className="nav-close" onClick={() => setMobileNav(false)}>
            <X size={20} />
          </button>
        </div>
        <div className="sidebar-label">РОБОЧИЙ ПРОСТІР</div>
        <nav>
          {nav.map(({ path, icon: Icon, label }) => (
            <Link
              key={path}
              to={path}
              className={'nav-item ' + (section === path ? 'active' : '')}
              aria-current={section === path ? 'page' : undefined}
            >
              <Icon size={18} />
              <span>{label}</span>
              {path === '/' && <span className="count-pill">{templates.length}</span>}
            </Link>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <div className="help-card">
            <div className="help-icon">
              <Activity size={17} />
            </div>
            <strong>Звітність без рутини</strong>
            <p>Створюйте та експортуйте документи за кілька кроків.</p>
          </div>
          <div className="user-menu">
            <div className="avatar">{user.email.slice(0, 1).toUpperCase()}</div>
            <div className="user-text">
              <strong>{user.email.split('@')[0]}</strong>
              <span>{isAdmin ? 'Адміністратор' : 'Користувач'}</span>
            </div>
            <button onClick={signOut} title="Вийти">
              <LogOut size={18} />
            </button>
          </div>
        </div>
      </aside>
      <div className="main-area">
        <header className="topbar">
          <button className="mobile-menu" onClick={() => setMobileNav(true)}>
            <Menu size={22} />
          </button>
          <div className="breadcrumbs">
            Робочий простір <span>/</span> <strong>{title}</strong>
          </div>
          <div className="top-actions">
            <span className="role-pill">
              <span className="status-dot" />
              {isAdmin ? 'Адміністратор' : 'Авторизовано'}
            </span>
            <div className="top-avatar">{user.email.slice(0, 1).toUpperCase()}</div>
          </div>
        </header>
        <main className="content">
          <Routes>
            <Route path="/" element={<Catalog user={user} templates={templates} />} />
            <Route path={GENERATE_PATH} element={<GeneratePage templates={templates} notify={notify} />} />
            <Route path="/designer" element={designer} />
            <Route path="/designer/:id" element={designer} />
            <Route path="/history" element={<History notify={notify} />} />
            <Route path="/subscriptions" element={<Subscriptions notify={notify} templates={templates} />} />
            <Route
              path="/profile"
              element={<Profile user={user} notify={notify} onDelete={leaveWorkspace} onLogout={signOut} />}
            />
            {/* Для звичайного користувача маршруту /admin немає, тож адреса веде на «Сторінку не знайдено».
                Основний захист — на сервері: адміністративні запити без ролі admin відхиляються. */}
            {isAdmin && (
              <Route
                path="/admin"
                element={
                  <Admin
                    templates={templates}
                    refresh={refresh}
                    notify={notify}
                    onOpenDesigner={id => navigate('/designer/' + id)}
                    setLeaveGuard={setLeaveGuard}
                  />
                }
              />
            )}
            <Route path="*" element={<NotFound />} />
          </Routes>
          {confirmLeave && (
            <UnsavedConfirm
              onStay={() => {
                setPendingNav(null);
                blocker.reset?.();
              }}
              onLeave={() => {
                setPendingNav(null);
                leaveGuard.current = null;
                confirmLeave();
              }}
            />
          )}
        </main>
        <footer className="footer">
          <span>© 2026 ReportGen. Навчальний проєкт КПІ.</span>
          <span>Версія 1.0.0</span>
        </footer>
      </div>
      <Notifier message={notice} onClose={closeNotice} />
    </div>
  );
}
