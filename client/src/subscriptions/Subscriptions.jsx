import { Ban, CalendarClock, Check, Plus, RefreshCcw, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { Button, Modal } from '../components/common.jsx';
import { ParameterForm, validateParams } from '../components/ParameterForm.jsx';

// ---- Розсилка звітів ----
// Розклад задається й показується за київським часом; сервер повторно перевіряє всі значення.
export const KYIV_DATETIME = new Intl.DateTimeFormat('uk-UA', {
  timeZone: 'Europe/Kyiv',
  weekday: 'short',
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

export const kyivDateTime = s => (s ? KYIV_DATETIME.format(new Date(s)) : '—');

export const WEEKDAY_NAMES = ['понеділок', 'вівторок', 'середа', 'четвер', 'пʼятниця', 'субота', 'неділя'];

export const FREQUENCY_LABELS = { daily: 'Щодня', weekly: 'Щотижня', monthly: 'Щомісяця' };

export const PERIOD_LABELS = {
  fixed: 'Фіксовані параметри',
  previous_day: 'Попередній день',
  previous_week: 'Попередній тиждень (пн–нд)',
  previous_month: 'Попередній місяць',
};

export const PERIOD_HINTS = {
  fixed: 'Звіт щоразу формується з однаковими параметрами, вказаними нижче.',
  previous_day: 'Дати звіту — вчорашня дата відносно запланованого запуску.',
  previous_week: 'Дати звіту — з понеділка по неділю тижня, що передує запуску.',
  previous_month: 'Дати звіту — з 1-го по останнє число попереднього місяця.',
};

// processing/sending — запуск виконується зараз (формування звіту / надсилання листа).
export const MAIL_STATUS = {
  sent: ['Надіслано', ''],
  error: ['Помилка надсилання', 'blocked'],
  retry: ['Очікує повтору', 'status-draft'],
  skipped: ['Пропущено', 'status-draft'],
  config_error: ['Помилка налаштувань', 'blocked'],
  processing: ['Формується', 'status-draft'],
  sending: ['Надсилається', 'status-draft'],
};

export const mailStatus = s => MAIL_STATUS[s] || [s, ''];

export const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export function scheduleText(s) {
  const at = ` о ${s.send_at}`;
  if (s.frequency === 'daily') return 'Щодня' + at;
  if (s.frequency === 'weekly') return `Щотижня, ${WEEKDAY_NAMES[(s.day_of_week || 1) - 1]},` + at;
  return (
    `Щомісяця, ${s.day_of_month}-го числа,` +
    at +
    (s.day_of_month > 28 ? ' (у коротших місяцях — останнього дня)' : '')
  );
}

export function subscriptionState(s) {
  if (!s.active) return ['Призупинено', 'status-archived'];
  if (s.attention) return ['Потребує уваги', 'blocked'];
  if (s.retrying) return ['Повтор після збою', 'status-draft'];
  return ['Активна', ''];
}

export const DATE_KEYS = ['date_from', 'date_to'];

// Форма створення або редагування підписки. initial — шаблон і параметри зі сторінки генерації.
export function SubscriptionForm({ templates, subscription, initial, notify, onClose, onSaved }) {
  const editing = Boolean(subscription);
  const [templateId, setTemplateId] = useState(subscription?.template_id || initial?.templateId || '');
  const [frequency, setFrequency] = useState(subscription?.frequency || 'weekly');
  const [dayOfWeek, setDayOfWeek] = useState(subscription?.day_of_week || 1);
  const [dayOfMonth, setDayOfMonth] = useState(subscription?.day_of_month || 1);
  const [sendAt, setSendAt] = useState(subscription?.send_at || '09:00');
  const [period, setPeriod] = useState(subscription?.report_period || 'fixed');
  const [parameters, setParameters] = useState(subscription?.parameters || initial?.parameters || {});
  const [fields, setFields] = useState(null),
    [errors, setErrors] = useState({}),
    [busy, setBusy] = useState(false);
  const available = templates.filter(t => t.is_published && !t.deleted_at);
  useEffect(() => {
    if (!templateId) {
      setFields([]);
      return;
    }
    let active = true;
    setFields(null);
    api('/templates/' + templateId + '/parameters')
      .then(r => {
        if (active) setFields(r.fields);
      })
      .catch(e => {
        if (active) {
          setFields([]);
          notify(e.message, true);
        }
      });
    return () => {
      active = false;
    };
  }, [templateId]);
  const dateCapable = (fields || []).filter(f => DATE_KEYS.includes(f.key) && f.type === 'date').length === 2;
  const dynamic = period !== 'fixed';
  const shown = (fields || []).filter(f => !(dynamic && DATE_KEYS.includes(f.key)));
  const clearError = key =>
    setErrors(e => {
      if (!e[key]) return e;
      const n = { ...e };
      delete n[key];
      return n;
    });
  const changeParam = (key, value) => {
    setParameters(p => ({ ...p, [key]: value }));
    clearError(key);
    if (key === 'date_to') clearError('date_from');
  };
  function chooseTemplate(id) {
    setTemplateId(id);
    setParameters({});
    setErrors({});
    if (period !== 'fixed') setPeriod('fixed');
  }
  async function save(e) {
    e.preventDefault();
    const errs = {};
    if (!templateId) errs.template_id = 'Оберіть шаблон';
    if (!TIME_RE.test(sendAt)) errs.send_at = 'Вкажіть час у форматі ГГ:ХХ';
    if (dynamic && !dateCapable)
      errs.report_period = 'У цьому шаблоні немає фільтрів дат — оберіть «Фіксовані параметри»';
    Object.assign(errs, validateParams(shown, parameters));
    setErrors(errs);
    if (Object.keys(errs).length) {
      notify(Object.values(errs)[0], true);
      return;
    }
    const params = Object.fromEntries(
      Object.entries(parameters).filter(
        ([k, v]) => shown.some(f => f.key === k) && String(v ?? '').trim() !== '',
      ),
    );
    const body = { frequency, send_at: sendAt, report_period: period, parameters: params };
    if (frequency === 'weekly') body.day_of_week = Number(dayOfWeek);
    if (frequency === 'monthly') body.day_of_month = Number(dayOfMonth);
    setBusy(true);
    try {
      const r = editing
        ? await api('/subscriptions/' + subscription.id, { method: 'PATCH', body })
        : await api('/subscriptions', { method: 'POST', body: { template_id: templateId, ...body } });
      onSaved(r.subscription, editing);
    } catch (err) {
      if (err.field) setErrors(x => ({ ...x, [err.field]: err.message }));
      notify(err.message, true);
      setBusy(false);
    }
  }
  const fieldError = key =>
    errors[key] && (
      <small id={'sub-' + key + '-error'} className="field-error" role="alert">
        {errors[key]}
      </small>
    );
  const invalid = key =>
    errors[key]
      ? { 'aria-invalid': 'true', 'aria-describedby': 'sub-' + key + '-error', className: 'field-invalid' }
      : {};
  return (
    <Modal
      title={editing ? 'Налаштування розсилки' : 'Нова розсилка'}
      onClose={onClose}
      className="modal-subscription"
    >
      <form className="sub-form" onSubmit={save} noValidate>
        {editing ? (
          <div className="sub-form-template">
            <span className="text-muted">Шаблон</span>
            <strong>{subscription.template_name}</strong>
          </div>
        ) : (
          <label htmlFor="sub-template">
            Шаблон звіту
            <select
              id="sub-template"
              value={templateId}
              onChange={e => {
                chooseTemplate(e.target.value);
                clearError('template_id');
              }}
              {...invalid('template_id')}
            >
              <option value="">— Оберіть опублікований шаблон —</option>
              {available.map(t => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
            {fieldError('template_id')}
            {!available.length && <small className="hint">Немає опублікованих шаблонів для розсилки.</small>}
          </label>
        )}
        <fieldset className="sub-fieldset">
          <legend>Розклад (київський час)</legend>
          <div className="sub-grid">
            <label htmlFor="sub-frequency">
              Періодичність
              <select
                id="sub-frequency"
                value={frequency}
                onChange={e => {
                  setFrequency(e.target.value);
                  clearError('frequency');
                }}
                {...invalid('frequency')}
              >
                {Object.entries(FREQUENCY_LABELS).map(([v, l]) => (
                  <option key={v} value={v}>
                    {l}
                  </option>
                ))}
              </select>
              {fieldError('frequency')}
            </label>
            {frequency === 'weekly' && (
              <label htmlFor="sub-dow">
                День тижня
                <select
                  id="sub-dow"
                  value={dayOfWeek}
                  onChange={e => {
                    setDayOfWeek(e.target.value);
                    clearError('day_of_week');
                  }}
                  {...invalid('day_of_week')}
                >
                  {WEEKDAY_NAMES.map((d, i) => (
                    <option key={d} value={i + 1}>
                      {d[0].toUpperCase() + d.slice(1)}
                    </option>
                  ))}
                </select>
                {fieldError('day_of_week')}
              </label>
            )}
            {frequency === 'monthly' && (
              <label htmlFor="sub-dom">
                Число місяця
                <select
                  id="sub-dom"
                  value={dayOfMonth}
                  onChange={e => {
                    setDayOfMonth(e.target.value);
                    clearError('day_of_month');
                  }}
                  {...invalid('day_of_month')}
                >
                  {Array.from({ length: 31 }, (_, i) => (
                    <option key={i} value={i + 1}>
                      {i + 1}
                    </option>
                  ))}
                </select>
                {fieldError('day_of_month')}
              </label>
            )}
            <label htmlFor="sub-time">
              Час надсилання
              <input
                id="sub-time"
                type="time"
                value={sendAt}
                onChange={e => {
                  setSendAt(e.target.value);
                  clearError('send_at');
                }}
                required
                {...invalid('send_at')}
              />
              {fieldError('send_at')}
            </label>
          </div>
          {frequency === 'monthly' && Number(dayOfMonth) > 28 && (
            <p className="hint sub-note">
              У місяцях, де немає {dayOfMonth}-го числа, звіт надійде в останній день місяця.
            </p>
          )}
        </fieldset>
        <fieldset className="sub-fieldset">
          <legend>Звітний період</legend>
          <label htmlFor="sub-period">
            Дані у звіті
            <select
              id="sub-period"
              value={period}
              onChange={e => {
                setPeriod(e.target.value);
                clearError('report_period');
              }}
              {...invalid('report_period')}
            >
              {Object.entries(PERIOD_LABELS).map(([v, l]) => (
                <option key={v} value={v} disabled={v !== 'fixed' && fields !== null && !dateCapable}>
                  {l}
                </option>
              ))}
            </select>
            {fieldError('report_period')}
          </label>
          <p className="hint sub-note">
            {fields !== null && templateId && !dateCapable
              ? 'У цьому шаблоні немає фільтрів дат, тому доступні лише фіксовані параметри.'
              : PERIOD_HINTS[period]}
          </p>
        </fieldset>
        <fieldset className="sub-fieldset">
          <legend>Параметри звіту</legend>
          {!templateId ? (
            <p className="hint">Спочатку оберіть шаблон.</p>
          ) : fields === null ? (
            <p className="hint" role="status">
              Завантаження параметрів…
            </p>
          ) : (
            <ParameterForm fields={shown} values={parameters} errors={errors} onChange={changeParam} />
          )}
        </fieldset>
        <div className="modal-actions">
          <Button type="button" secondary onClick={onClose}>
            Скасувати
          </Button>
          <Button loading={busy} disabled={fields === null && Boolean(templateId)} icon={Check}>
            {editing ? 'Зберегти зміни' : 'Створити розсилку'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export function SubscriptionHistory({ subscription, onClose }) {
  const [logs, setLogs] = useState(null),
    [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    api(`/subscriptions/${subscription.id}/logs`)
      .then(r => {
        if (active) setLogs(r.logs);
      })
      .catch(e => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, []);
  return (
    <Modal title={'Історія надсилань — ' + subscription.template_name} onClose={onClose}>
      {error ? (
        <p className="field-error" role="alert">
          {error}
        </p>
      ) : logs === null ? (
        <p className="hint" role="status">
          Завантаження…
        </p>
      ) : !logs.length ? (
        <p className="hint">
          Надсилань ще не було. Перший лист надійде {kyivDateTime(subscription.next_run_at)}.
        </p>
      ) : (
        <ul className="sub-log">
          {logs.map(l => {
            const [label, cls] = mailStatus(l.status);
            return (
              <li key={l.id}>
                <div>
                  <span className={'status-label ' + cls}>{label}</span>
                  <time dateTime={l.created_at}>{kyivDateTime(l.created_at)}</time>
                </div>
                {l.details && <p>{l.details}</p>}
              </li>
            );
          })}
        </ul>
      )}
      <p className="hint">Показано до 20 останніх записів.</p>
      <div className="modal-actions">
        <Button type="button" secondary onClick={onClose}>
          Закрити
        </Button>
      </div>
    </Modal>
  );
}

export function SubscriptionDelete({ subscription, notify, onClose, onDone }) {
  const [busy, setBusy] = useState(false);
  async function confirm() {
    setBusy(true);
    try {
      await api('/subscriptions/' + subscription.id, { method: 'DELETE' });
      onDone();
    } catch (e) {
      notify(e.message, true);
      setBusy(false);
    }
  }
  return (
    <Modal title="Видалити розсилку?" onClose={onClose}>
      <p>
        Розсилку звіту <strong>«{subscription.template_name}»</strong> (
        {scheduleText(subscription).toLowerCase()}) буде видалено разом з історією її надсилань. Дію не можна
        скасувати.
      </p>
      <p className="hint">
        Якщо потрібно лише тимчасово зупинити листи, скористайтеся кнопкою «Призупинити».
      </p>
      <div className="modal-actions">
        <Button type="button" secondary onClick={onClose}>
          Скасувати
        </Button>
        <Button type="button" danger icon={Trash2} loading={busy} onClick={confirm}>
          Видалити
        </Button>
      </div>
    </Modal>
  );
}

export function SubscriptionCard({ s, busy, onEdit, onToggle, onHistory, onDelete }) {
  const [state, stateCls] = subscriptionState(s);
  const [lastLabel, lastCls] = s.last_status ? mailStatus(s.last_status) : [];
  const canResume = !s.active && !s.template_archived && s.template_published;
  return (
    <article
      className={'sub-card' + (s.attention ? ' sub-card-warn' : '') + (s.active ? '' : ' sub-card-paused')}
      aria-label={'Розсилка: ' + s.template_name}
    >
      <header className="sub-card-head">
        <div>
          <h3>{s.template_name}</h3>
          {!s.own && <small className="cell-sub">Власник: {s.email}</small>}
        </div>
        <span className={'status-label ' + stateCls}>{state}</span>
      </header>
      {s.attention && (
        <p className="sub-attention" role="note">
          <Ban size={15} /> {s.attention}
        </p>
      )}
      <dl className="sub-meta">
        <div>
          <dt>Розклад</dt>
          <dd>{scheduleText(s)}</dd>
        </div>
        <div>
          <dt>Звітний період</dt>
          <dd>{PERIOD_LABELS[s.report_period] || PERIOD_LABELS.fixed}</dd>
        </div>
        <div>
          <dt>Наступний запуск</dt>
          <dd>
            {s.active
              ? s.template_published
                ? kyivDateTime(s.next_run_at) + (s.retrying ? ' (повтор після збою SMTP)' : '')
                : 'не заплановано — шаблон не опублікований'
              : '— (призупинено)'}
          </dd>
        </div>
        <div>
          <dt>Останнє надсилання</dt>
          <dd>
            {s.last_status ? (
              <>
                <span className={'status-label ' + lastCls}>{lastLabel}</span> {kyivDateTime(s.last_run_at)}
              </>
            ) : (
              'ще не було'
            )}
          </dd>
        </div>
      </dl>
      {s.last_details && s.last_status !== 'sent' && <p className="sub-last-details">{s.last_details}</p>}
      <div className="sub-actions">
        {s.own && (
          <button
            type="button"
            className="tiny-action"
            onClick={onEdit}
            disabled={busy || s.template_archived || !s.template_published}
            title={
              s.template_archived
                ? 'Шаблон в архіві'
                : !s.template_published
                  ? 'Шаблон не опублікований'
                  : undefined
            }
          >
            Редагувати
          </button>
        )}
        <button
          type="button"
          className="tiny-action"
          onClick={onToggle}
          disabled={busy || (!s.active && !canResume)}
          title={!s.active && !canResume ? 'Шаблон недоступний для розсилки' : undefined}
        >
          {busy ? 'Зачекайте…' : s.active ? 'Призупинити' : 'Відновити'}
        </button>
        <button type="button" className="tiny-action" onClick={onHistory}>
          Історія
        </button>
        {s.own && (
          <button type="button" className="tiny-action sub-delete" onClick={onDelete} disabled={busy}>
            <Trash2 size={12} /> Видалити
          </button>
        )}
      </div>
    </article>
  );
}

export function Subscriptions({ notify, templates }) {
  const [items, setItems] = useState(null),
    [error, setError] = useState(''),
    [info, setInfo] = useState({ limit: 20, own_count: 0 }),
    [dialog, setDialog] = useState(null),
    [busyId, setBusyId] = useState('');
  const mounted = useRef(false);
  const load = () =>
    api('/subscriptions')
      .then(r => {
        if (!mounted.current) return;
        setItems(r.subscriptions);
        setInfo({ limit: r.limit ?? 20, own_count: r.own_count ?? r.subscriptions.length });
        setError('');
      })
      .catch(e => {
        if (mounted.current)
          setError(
            e instanceof TypeError ? 'немає зв’язку із сервером. Перевірте підключення до мережі' : e.message,
          );
      });
  // useEffect має повертати лише функцію очищення: якщо передати load напряму, React отримає Promise і під час
  // розмонтування спробує викликати його як функцію (білий екран). mounted — щоб відповіді, що надійшли після
  // виходу зі сторінки, не оновлювали стан і не показували помилок.
  useEffect(() => {
    mounted.current = true;
    load();
    return () => {
      mounted.current = false;
    };
  }, []);
  async function toggle(s) {
    setBusyId(s.id);
    try {
      await api('/subscriptions/' + s.id, { method: 'PATCH', body: { active: !s.active } });
      await load();
      notify(
        s.active ? `Розсилку «${s.template_name}» призупинено` : `Розсилку «${s.template_name}» відновлено`,
      );
    } catch (e) {
      notify(e.message, true);
    } finally {
      if (mounted.current) setBusyId('');
    }
  }
  const full = info.own_count >= info.limit;
  const close = () => setDialog(null);
  return (
    <>
      <div className="page-intro">
        <div>
          <div className="eyebrow">АВТОМАТИЗАЦІЯ</div>
          <h1>Розсилка звітів</h1>
          <p>Звіти формуються за розкладом (київський час) і надходять PDF-вкладенням на вашу пошту.</p>
        </div>
        <Button
          icon={Plus}
          onClick={() => setDialog({ type: 'create' })}
          disabled={items === null || full}
          title={full ? `Досягнуто ліміту ${info.limit} підписок` : undefined}
        >
          Нова розсилка
        </Button>
      </div>
      <div className="panel">
        <div className="panel-header">
          <CalendarClock size={21} />
          <div>
            <h2>Мої розсилки</h2>
            <p>
              {items === null
                ? 'Завантаження…'
                : `Підписок: ${info.own_count} з ${info.limit}` +
                  (full ? ' — ліміт вичерпано, видаліть непотрібні' : '')}
            </p>
          </div>
        </div>
        {error ? (
          <div className="sub-empty" role="alert">
            <p className="field-error">Не вдалося завантажити розсилки: {error}</p>
            <Button
              secondary
              icon={RefreshCcw}
              onClick={() => {
                setError('');
                setItems(null);
                load();
              }}
            >
              Спробувати ще раз
            </Button>
          </div>
        ) : items === null ? (
          <p className="hint" role="status">
            Завантаження розсилок…
          </p>
        ) : !items.length ? (
          <div className="sub-empty">
            <CalendarClock size={28} />
            <p>Розсилок поки немає. Створіть першу — і звіт надходитиме на пошту автоматично.</p>
            <Button icon={Plus} onClick={() => setDialog({ type: 'create' })}>
              Нова розсилка
            </Button>
          </div>
        ) : (
          <div className="sub-list">
            {items.map(s => (
              <SubscriptionCard
                key={s.id}
                s={s}
                busy={busyId === s.id}
                onEdit={() => setDialog({ type: 'edit', s })}
                onToggle={() => toggle(s)}
                onHistory={() => setDialog({ type: 'history', s })}
                onDelete={() => setDialog({ type: 'delete', s })}
              />
            ))}
          </div>
        )}
      </div>
      {dialog?.type === 'create' && (
        <SubscriptionForm
          templates={templates}
          notify={notify}
          onClose={close}
          onSaved={sub => {
            close();
            load();
            notify(`Розсилку створено. Перший лист: ${kyivDateTime(sub.next_run_at)}`);
          }}
        />
      )}
      {dialog?.type === 'edit' && (
        <SubscriptionForm
          templates={templates}
          subscription={dialog.s}
          notify={notify}
          onClose={close}
          onSaved={sub => {
            close();
            load();
            notify(
              `Зміни збережено. Наступний запуск: ${sub.active ? kyivDateTime(sub.next_run_at) : 'розсилку призупинено'}`,
            );
          }}
        />
      )}
      {dialog?.type === 'history' && <SubscriptionHistory subscription={dialog.s} onClose={close} />}
      {dialog?.type === 'delete' && (
        <SubscriptionDelete
          subscription={dialog.s}
          notify={notify}
          onClose={close}
          onDone={() => {
            close();
            load();
            notify(`Розсилку «${dialog.s.template_name}» видалено`);
          }}
        />
      )}
    </>
  );
}
