import { FileUp, Mail, Users } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api, shortDate } from '../api.js';
import { Button } from '../components/common.jsx';
import { mailStatus } from '../subscriptions/Subscriptions.jsx';
import { TemplatesManager } from '../templates/TemplatesManager.jsx';

export function Admin({ templates, refresh, notify, onOpenDesigner, setLeaveGuard }) {
  const [users, setUsers] = useState([]),
    [logs, setLogs] = useState([]),
    [file, setFile] = useState(null),
    [uploadName, setUploadName] = useState(''),
    [busy, setBusy] = useState(false);
  const mounted = useRef(false);
  const load = () => {
    api('/users')
      .then(r => {
        if (mounted.current) setUsers(r.users);
      })
      .catch(e => {
        if (mounted.current) notify(e.message, true);
      });
    api('/admin/mail-logs')
      .then(r => {
        if (mounted.current) setLogs(r.logs);
      })
      .catch(e => {
        if (mounted.current) notify(e.message, true);
      });
  };
  // load не передаємо в useEffect напряму — див. коментар у Subscriptions.
  useEffect(() => {
    mounted.current = true;
    load();
    return () => {
      mounted.current = false;
    };
  }, []);
  async function change(u, patch) {
    try {
      await api('/users/' + u.id, { method: 'PATCH', body: patch });
      load();
      notify('Дані користувача оновлено');
    } catch (e) {
      notify(e.message, true);
    }
  }
  async function upload() {
    if (!file) return notify('Оберіть файл DOCX або HTML', true);
    setBusy(true);
    try {
      const form = new FormData();
      form.append('file', file);
      form.append('name', uploadName || file.name);
      await api('/templates/upload', { method: 'POST', body: form });
      setFile(null);
      setUploadName('');
      await refresh();
      notify('Шаблон завантажено. Опублікуйте його в каталозі.');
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
          <div className="eyebrow">АДМІНІСТРУВАННЯ</div>
          <h1>Панель керування</h1>
          <p>Управління користувачами, шаблонами й автоматичними завданнями.</p>
        </div>
      </div>
      <div className="panel">
        <div className="panel-header">
          <Users size={21} />
          <div>
            <h2>Користувачі</h2>
            <p>Призначення ролей і блокування доступу</p>
          </div>
        </div>
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th>Email</th>
                <th>Роль</th>
                <th>Статус</th>
                <th>Зареєстровано</th>
                <th>Дії</th>
              </tr>
            </thead>
            <tbody>
              {users.map(u => (
                <tr key={u.id}>
                  <td>{u.email}</td>
                  <td>
                    <select value={u.role} onChange={e => change(u, { role: e.target.value })}>
                      <option value="user">Користувач</option>
                      <option value="admin">Адміністратор</option>
                    </select>
                  </td>
                  <td>
                    <span className={'status-label ' + (u.is_blocked ? 'blocked' : '')}>
                      {u.is_blocked ? 'Заблоковано' : 'Активний'}
                    </span>
                  </td>
                  <td>{shortDate(u.created_at)}</td>
                  <td>
                    <button className="tiny-action" onClick={() => change(u, { is_blocked: !u.is_blocked })}>
                      {u.is_blocked ? 'Розблокувати' : 'Блокувати'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <div className="two-panel">
        <div className="panel">
          <div className="panel-header">
            <FileUp size={20} />
            <div>
              <h2>Імпорт шаблону</h2>
              <p>Формати DOCX або HTML</p>
            </div>
          </div>
          <label>
            Назва шаблону
            <input
              value={uploadName}
              onChange={e => setUploadName(e.target.value)}
              placeholder="Наприклад, Акт виконаних робіт"
            />
          </label>
          <label>
            Файл
            <input type="file" accept=".docx,.html,.htm" onChange={e => setFile(e.target.files[0])} />
          </label>
          <Button onClick={upload} loading={busy} icon={FileUp}>
            Завантажити
          </Button>
        </div>
        <div className="panel">
          <div className="panel-header">
            <Mail size={20} />
            <div>
              <h2>Журнал розсилок</h2>
              <p>Останні 100 спроб відправки</p>
            </div>
          </div>
          {logs.length ? (
            logs.slice(0, 7).map(l => (
              <div className="simple-row" key={l.id}>
                <span>
                  {shortDate(l.created_at)}
                  <small>{l.details}</small>
                </span>
                <span className={'status-label ' + mailStatus(l.status)[1]}>{mailStatus(l.status)[0]}</span>
              </div>
            ))
          ) : (
            <p className="hint">Записів поки немає. Для відправки налаштуйте SMTP у server/.env.</p>
          )}
        </div>
      </div>
      <TemplatesManager
        notify={notify}
        refresh={refresh}
        onOpenDesigner={onOpenDesigner}
        setLeaveGuard={setLeaveGuard}
        templates={templates}
      />
    </>
  );
}
