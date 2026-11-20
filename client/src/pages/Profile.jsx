import { LogOut, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { api } from '../api.js';
import { Button } from '../components/common.jsx';

export function Profile({ user, notify, onDelete, onLogout }) {
  const [password, setPassword] = useState(''),
    [confirm, setConfirm] = useState(false),
    [busy, setBusy] = useState(false);
  async function remove() {
    setBusy(true);
    try {
      const r = await api('/me', { method: 'DELETE', body: { password } });
      notify(
        'Обліковий запис видалено' +
          (r.archived_templates ? `. Шаблонів переміщено в архів: ${r.archived_templates}` : '') +
          (r.deleted_templates ? `. Видалено чернеток: ${r.deleted_templates}` : ''),
      );
      onDelete();
    } catch (e) {
      notify(e.message, true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <div className="page-intro">
        <div>
          <div className="eyebrow">БЕЗПЕКА</div>
          <h1>Мій профіль</h1>
          <p>Ваш обліковий запис і керування сеансом.</p>
        </div>
      </div>
      <div className="panel profile-panel">
        <div className="profile-line">
          <div className="avatar bigger">{user.email.slice(0, 1).toUpperCase()}</div>
          <div>
            <h2>{user.email}</h2>
            <span className="text-muted">Роль: {user.role === 'admin' ? 'Адміністратор' : 'Користувач'}</span>
          </div>
        </div>
        <div className="divider-line" />
        <Button secondary icon={LogOut} onClick={onLogout}>
          Вийти із системи
        </Button>
        <div className="danger-zone">
          <h3>Видалення облікового запису</h3>
          <p>
            Ця дія незворотна. Ваші підписки, історію звітів і неопубліковані шаблони буде видалено. Шаблони,
            якими користуються інші (опубліковані або з їхніми підписками чи звітами), буде переміщено в архів
            без зазначення власника, а підписки інших користувачів на них — призупинено.
          </p>
          {!confirm ? (
            <Button danger secondary icon={Trash2} onClick={() => setConfirm(true)}>
              Видалити акаунт
            </Button>
          ) : (
            <>
              <label>
                Введіть поточний пароль для підтвердження
                <input type="password" value={password} onChange={e => setPassword(e.target.value)} />
              </label>
              <Button danger loading={busy} onClick={remove}>
                Підтвердити видалення
              </Button>{' '}
              <button className="plain-link" onClick={() => setConfirm(false)}>
                Скасувати
              </button>
            </>
          )}
        </div>
      </div>
    </>
  );
}
