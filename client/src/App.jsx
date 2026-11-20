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
import { api } from './api.js';
import { Auth } from './components/Auth.jsx';
import { Brand, Notifier } from './components/common.jsx';
import { takeVerifyToken } from './components/EmailVerification.jsx';
import { UnsavedConfirm } from './components/draftPreview.jsx';
import { Designer } from './designer/Designer.jsx';
import { Admin } from './pages/Admin.jsx';
import { Catalog } from './pages/Catalog.jsx';
import { GeneratePage } from './pages/GeneratePage.jsx';
import { History } from './pages/History.jsx';
import { Profile } from './pages/Profile.jsx';
import { Subscriptions } from './subscriptions/Subscriptions.jsx';

export function App() {
  const [user, setUser] = useState(null),
    [checked, setChecked] = useState(false),
    [page, setPage] = useState('catalog'),
    [templates, setTemplates] = useState([]),
    [generation, setGeneration] = useState(null),
    [notice, setNotice] = useState(null),
    [mobileNav, setMobileNav] = useState(false),
    [designerId, setDesignerId] = useState(''),
    [pendingNav, setPendingNav] = useState(null),
    [verifyToken, setVerifyToken] = useState(takeVerifyToken);
  const leaveGuard = useRef(null);
  // Сторінка з незбереженими змінами реєструє перевірку, і перехід тоді потребує підтвердження.
  const guardedNav = fn => {
    if (leaveGuard.current?.()) {
      setPendingNav(() => fn);
      return;
    }
    fn();
  };
  const noticeSeq = useRef(0);
  const notify = (text, error = false) => setNotice({ text, error, id: ++noticeSeq.current });
  // Застарілу помилку прибираємо після успішної операції без власного повідомлення і при зміні розділу.
  const clearError = () => setNotice(n => (n?.error ? null : n));
  notify.clearError = clearError;
  const closeNotice = id => setNotice(n => (n && n.id === id ? null : n));
  async function refresh() {
    try {
      const r = await api('/templates');
      setTemplates(r.templates);
    } catch (e) {
      notify(e.message, true);
    }
  }
  useEffect(() => {
    api('/me')
      .then(r => {
        setUser(r.user);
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
    try {
      await api('/auth/logout', { method: 'POST' });
      setUser(null);
      setPage('catalog');
    } catch (e) {
      notify(e.message, true);
    }
  }
  async function openTemplate(t) {
    try {
      // Запит шаблону заодно перевіряє доступ до нього.
      const [, p] = await Promise.all([api('/templates/' + t.id), api('/templates/' + t.id + '/parameters')]);
      setGeneration({ template: t, fields: p.fields, key: Date.now() });
      setPage('generate');
      clearError();
    } catch (e) {
      notify(e.message, true);
    }
  }
  if (!checked)
    return (
      <div className="loading-screen">
        <Brand />
        <p>Завантаження…</p>
      </div>
    );
  if (!user || verifyToken)
    return (
      <>
        <Auth
          verifyToken={verifyToken}
          onVerified={() => setVerifyToken('')}
          onAuth={u => {
            setUser(u);
            setPage('catalog');
            clearError();
          }}
          notify={notify}
        />
        <Notifier message={notice} onClose={closeNotice} />
      </>
    );
  const nav = [
    ['catalog', Grid2X2, 'Каталог шаблонів'],
    ['designer', LayoutTemplate, 'Конструктор'],
    ['history', Archive, 'Історія звітів'],
    ['subscriptions', CalendarClock, 'Розсилка'],
    ...(user.role === 'admin' ? [['admin', Users, 'Адміністрування']] : []),
    ['profile', ShieldCheck, 'Мій профіль'],
  ];
  // designerTemplate — ID шаблону з адмін-панелі; без нього конструктор відкриває новий шаблон.
  function go(next, designerTemplate = '') {
    guardedNav(() => {
      setDesignerId(designerTemplate);
      setPage(next);
      setMobileNav(false);
      clearError();
    });
  }
  return (
    <div className="app-shell">
      <aside className={'sidebar ' + (mobileNav ? 'sidebar-open' : '')}>
        <div className="sidebar-logo">
          <Brand />
          <button className="nav-close" onClick={() => setMobileNav(false)}>
            <X size={20} />
          </button>
        </div>
        <div className="sidebar-label">РОБОЧИЙ ПРОСТІР</div>
        <nav>
          {nav.map(([id, Icon, label]) => (
            <button
              key={id}
              className={
                'nav-item ' + (page === id || (page === 'generate' && id === 'catalog') ? 'active' : '')
              }
              onClick={() => go(id)}
            >
              <Icon size={18} />
              <span>{label}</span>
              {id === 'catalog' && <span className="count-pill">{templates.length}</span>}
            </button>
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
              <span>{user.role === 'admin' ? 'Адміністратор' : 'Користувач'}</span>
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
            Робочий простір <span>/</span>{' '}
            <strong>
              {page === 'generate' ? 'Генерація звіту' : nav.find(n => n[0] === page)?.[2] || ''}
            </strong>
          </div>
          <div className="top-actions">
            <span className="role-pill">
              <span className="status-dot" />
              {user.role === 'admin' ? 'Адміністратор' : 'Авторизовано'}
            </span>
            <div className="top-avatar">{user.email.slice(0, 1).toUpperCase()}</div>
          </div>
        </header>
        <main className="content">
          {page === 'catalog' && (
            <Catalog
              user={user}
              templates={templates}
              onOpen={openTemplate}
              onCreate={() => go('designer')}
            />
          )}
          {page === 'generate' && generation && (
            <GeneratePage
              key={generation.key}
              template={generation.template}
              fields={generation.fields}
              templates={templates}
              notify={notify}
              onBack={() => go('catalog')}
            />
          )}
          {page === 'designer' && (
            <Designer
              key={designerId || 'new'}
              initialId={designerId}
              user={user}
              templates={templates}
              refresh={refresh}
              notify={notify}
              onDone={() => go('catalog')}
              setLeaveGuard={fn => {
                leaveGuard.current = fn;
              }}
            />
          )}
          {page === 'admin' && user.role === 'admin' && (
            <Admin
              templates={templates}
              refresh={refresh}
              notify={notify}
              onOpenDesigner={id => go('designer', id)}
            />
          )}
          {page === 'subscriptions' && <Subscriptions notify={notify} templates={templates} />}
          {page === 'history' && <History notify={notify} />}
          {page === 'profile' && (
            <Profile user={user} notify={notify} onDelete={() => setUser(null)} onLogout={signOut} />
          )}
          {pendingNav && (
            <UnsavedConfirm
              onStay={() => setPendingNav(null)}
              onLeave={() => {
                const fn = pendingNav;
                setPendingNav(null);
                leaveGuard.current = null;
                fn();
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
