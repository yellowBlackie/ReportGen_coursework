import { Check, FileText, FileUp, LayoutTemplate, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api, shortDate } from '../api.js';
import { Button, Modal } from '../components/common.jsx';
import { DraftPreviewPane, UnsavedConfirm, useBeforeUnload } from '../components/draftPreview.jsx';
import { TagSettings } from './TagSettings.jsx';

// ---- Керування шаблонами ----
export const SOURCE_LABELS = { builder: 'Конструктор', html: 'HTML', docx: 'DOCX' };

export const statusOf = t => (t.deleted_at ? 'archived' : t.is_published ? 'published' : 'draft');

export const STATUS_LABELS = { published: 'Опубліковано', draft: 'Чернетка', archived: 'В архіві' };

// Підтвердження архівування з реальними наслідками (кількість підписок, користувачів, записів історії).
export function ArchiveConfirm({ template, notify, onClose, onDone }) {
  const [usage, setUsage] = useState(null),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    api('/templates/' + template.id + '/usage')
      .then(r => {
        if (active) setUsage(r.usage);
      })
      .catch(e => {
        if (active) {
          notify(e.message, true);
          onClose();
        }
      });
    return () => {
      active = false;
    };
  }, [template.id]);
  async function confirm() {
    setBusy(true);
    try {
      const r = await api('/templates/' + template.id, { method: 'DELETE' });
      notify(
        `Шаблон «${template.name}» переміщено в архів` +
          (r.paused_subscriptions ? `; призупинено підписок: ${r.paused_subscriptions}` : ''),
      );
      onDone();
    } catch (e) {
      notify(e.message, true);
      setBusy(false);
    }
  }
  return (
    <Modal title="Видалити шаблон?" onClose={onClose}>
      <p>
        Шаблон <strong>«{template.name}»</strong> буде переміщено в архів:
      </p>
      {!usage ? (
        <p className="hint">Перевіряємо пов'язані дані…</p>
      ) : (
        <ul className="consequences">
          <li>він зникне з каталогу та стане недоступним для генерації;</li>
          <li>
            {usage.active_subscriptions ? (
              <>
                буде призупинено <strong>{usage.active_subscriptions}</strong> активних підписок (
                {usage.subscribers} корист.) — підписки не видаляються;
              </>
            ) : (
              'активних підписок немає;'
            )}
          </li>
          <li>
            історія звітів зберігається
            {usage.reports ? (
              <>
                {' '}
                (записів: <strong>{usage.reports}</strong>)
              </>
            ) : (
              ''
            )}
            ;
          </li>
          <li>
            адміністратор може відновити шаблон; розсилку після відновлення користувачі вмикають самостійно.
          </li>
        </ul>
      )}
      <div className="modal-actions">
        <Button secondary onClick={onClose} autoFocus>
          Скасувати
        </Button>
        <Button danger icon={Trash2} loading={busy} disabled={!usage} onClick={confirm}>
          Видалити в архів
        </Button>
      </div>
    </Modal>
  );
}

// Перегляд: відомості про шаблон і його вміст (у ізольованому iframe без скриптів).
export function TemplateView({ template, notify, onClose }) {
  const [full, setFull] = useState(null),
    [usage, setUsage] = useState(null);
  useEffect(() => {
    let active = true;
    Promise.all([api('/templates/' + template.id), api('/templates/' + template.id + '/usage')])
      .then(([t, u]) => {
        if (active) {
          setFull(t.template);
          setUsage(u.usage);
        }
      })
      .catch(e => {
        if (active) {
          notify(e.message, true);
          onClose();
        }
      });
    return () => {
      active = false;
    };
  }, [template.id]);
  const doc = full
    ? `<!doctype html><html lang="uk"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"><style>body{font-family:Arial,sans-serif;font-size:12px;line-height:1.55;color:#1d2433;padding:16px;margin:0}table{border-collapse:collapse;width:100%}th,td{border:1px solid #cdd5e2;padding:6px;text-align:left}img{max-width:100%;height:auto}</style></head><body>${full.content_html}</body></html>`
    : '';
  return (
    <Modal title={`Шаблон «${template.name}»`} onClose={onClose} wide>
      {!full ? (
        <p className="hint">Завантаження…</p>
      ) : (
        <>
          <dl className="template-meta-list">
            <dt>Опис</dt>
            <dd>{full.description || '—'}</dd>
            <dt>Власник</dt>
            <dd>{template.owner_email || 'Власника видалено (обліковий запис видалено)'}</dd>
            <dt>Джерело</dt>
            <dd>
              {SOURCE_LABELS[full.source_type]}
              {full.source_type === 'docx' && (
                <small className="hint-inline"> (зберігається як перетворений HTML)</small>
              )}
            </dd>
            <dt>Статус</dt>
            <dd>{STATUS_LABELS[statusOf(template)]}</dd>
            <dt>Створено / змінено</dt>
            <dd>
              {shortDate(full.created_at)} / {shortDate(full.updated_at)}
            </dd>
            <dt>Змінні теги</dt>
            <dd>
              {(full.variables || []).length
                ? full.variables.map(v => (
                    <code key={v} className="tag-chip">
                      {'{{' + v + '}}'}
                    </code>
                  ))
                : '—'}
            </dd>
            {usage && (
              <>
                <dt>Використання</dt>
                <dd>
                  підписок: {usage.subscriptions} (активних {usage.active_subscriptions}), звітів в історії:{' '}
                  {usage.reports}
                </dd>
              </>
            )}
          </dl>
          <iframe title="Вміст шаблону" sandbox="" srcDoc={doc} className="template-content-frame" />
        </>
      )}
    </Modal>
  );
}

// Редагування: назва й опис — для всіх типів; вміст — у конструкторі (конструктор) або HTML / заміна файлу (HTML, DOCX).
export function TemplateEdit({ template, notify, onClose, onSaved, onOpenDesigner }) {
  const [full, setFull] = useState(null),
    [name, setName] = useState(template.name),
    [description, setDescription] = useState(template.description || ''),
    [html, setHtml] = useState(''),
    [file, setFile] = useState(null),
    [busy, setBusy] = useState(''),
    [showPreview, setShowPreview] = useState(false),
    [confirmClose, setConfirmClose] = useState(false);
  // Незбережені зміни назви, опису чи HTML: закриття вікна потребує підтвердження.
  const dirty =
    Boolean(full) &&
    (html !== full.content_html || name !== full.name || description !== (full.description || ''));
  useBeforeUnload(dirty);
  const requestClose = () => (dirty ? setConfirmClose(true) : onClose());
  useEffect(() => {
    let active = true;
    api('/templates/' + template.id)
      .then(r => {
        if (active) {
          setFull(r.template);
          setHtml(r.template.content_html);
        }
      })
      .catch(e => {
        if (active) {
          notify(e.message, true);
          onClose();
        }
      });
    return () => {
      active = false;
    };
  }, [template.id]);
  const run = async (kind, fn, message) => {
    setBusy(kind);
    try {
      const r = await fn();
      if (r?.template) {
        setFull(r.template);
        setHtml(r.template.content_html);
        setName(r.template.name);
        setDescription(r.template.description || '');
      }
      notify(message);
      onSaved();
    } catch (e) {
      notify(e.message, true);
    } finally {
      setBusy('');
    }
  };
  const saveMeta = () => {
    if (!name.trim()) return notify('Введіть назву шаблону', true);
    run(
      'meta',
      () => api('/templates/' + template.id, { method: 'PUT', body: { name, description } }),
      'Назву та опис збережено',
    );
  };
  const saveHtml = () =>
    run(
      'html',
      () => api('/templates/' + template.id + '/content', { method: 'PUT', body: { content_html: html } }),
      'HTML шаблону збережено (вміст очищено так само, як під час імпорту)',
    );
  const replace = () => {
    if (!file) return notify('Оберіть файл DOCX або HTML', true);
    const form = new FormData();
    form.append('file', file);
    run(
      'file',
      () => api('/templates/' + template.id + '/upload', { method: 'POST', body: form }),
      'Файл шаблону замінено',
    );
  };
  return (
    <Modal title={`Редагування «${template.name}»`} onClose={requestClose} wide>
      {confirmClose && (
        <UnsavedConfirm
          text="Зміни шаблону не збережено. Якщо закрити вікно, їх буде втрачено."
          onStay={() => setConfirmClose(false)}
          onLeave={() => {
            setConfirmClose(false);
            onClose();
          }}
        />
      )}
      {!full ? (
        <p className="hint">Завантаження…</p>
      ) : (
        <>
          <div className="edit-section">
            <label>
              Назва
              <input value={name} maxLength={180} onChange={e => setName(e.target.value)} />
            </label>
            <label>
              Опис
              <textarea
                rows="2"
                maxLength={2000}
                value={description}
                onChange={e => setDescription(e.target.value)}
              />
            </label>
            <Button icon={Check} loading={busy === 'meta'} onClick={saveMeta}>
              Зберегти назву й опис
            </Button>
          </div>
          {full.source_type === 'builder' ? (
            <div className="edit-section">
              <h3>Вміст</h3>
              <p className="hint">Шаблон створено в конструкторі — вміст редагується там.</p>
              <Button secondary icon={LayoutTemplate} onClick={() => onOpenDesigner(template.id)}>
                Відкрити в конструкторі
              </Button>
            </div>
          ) : (
            <>
              <div className="edit-section">
                <h3>HTML-вміст</h3>
                <p className="hint">
                  {full.source_type === 'docx'
                    ? 'Оригінальний DOCX не зберігається: тут редагується HTML, отриманий після перетворення. Шрифти, кольори, інтервали Word та інші непідтримувані елементи не відновлюються.'
                    : 'Редагується очищений HTML шаблону.'}{' '}
                  Під час збереження вміст проходить те саме очищення, що й під час імпорту (скрипти,
                  посилання й зовнішні ресурси вилучаються). Налаштування тегів, які лишилися у вмісті,
                  зберігаються; нові теги отримують типові налаштування.
                </p>
                <textarea
                  className="html-editor"
                  aria-label="HTML шаблону"
                  rows="12"
                  spellCheck="false"
                  value={html}
                  onChange={e => setHtml(e.target.value)}
                />
                <div className="button-row">
                  <Button icon={Check} loading={busy === 'html'} onClick={saveHtml}>
                    Зберегти HTML
                  </Button>
                  <Button
                    secondary
                    icon={FileText}
                    aria-pressed={showPreview}
                    onClick={() => setShowPreview(v => !v)}
                  >
                    {showPreview ? 'Сховати перегляд' : 'Перегляд без збереження'}
                  </Button>
                  {html !== full.content_html && (
                    <span className="unsaved-pill" role="status">
                      HTML змінено, не збережено
                    </span>
                  )}
                </div>
                {showPreview && (
                  <DraftPreviewPane
                    title="Перегляд незбереженого HTML"
                    delay={1500}
                    payload={html.trim() ? { template_id: template.id, content_html: html } : null}
                    active={showPreview}
                    notify={notify}
                  />
                )}
              </div>
              <div className="edit-section">
                <h3>Заміна файлу</h3>
                <p className="hint">
                  Новий DOCX або HTML замінить вміст. Назва, опис, публікація, підписки та налаштування
                  наявних тегів зберігаються.
                </p>
                <label>
                  Новий файл
                  <input
                    type="file"
                    accept=".docx,.html,.htm"
                    onChange={e => setFile(e.target.files[0] || null)}
                  />
                </label>
                <Button secondary icon={FileUp} loading={busy === 'file'} onClick={replace}>
                  Замінити файл
                </Button>
              </div>
            </>
          )}
        </>
      )}
    </Modal>
  );
}

export function TemplatesManager({ notify, refresh, onOpenDesigner, templates }) {
  const [items, setItems] = useState(null),
    [archiveOk, setArchiveOk] = useState(true),
    [search, setSearch] = useState(''),
    [type, setType] = useState(''),
    [status, setStatus] = useState('active'),
    [dialog, setDialog] = useState(null),
    [busyId, setBusyId] = useState('');
  const mounted = useRef(false);
  const load = () =>
    api('/admin/templates')
      .then(r => {
        if (mounted.current) {
          setItems(r.templates);
          setArchiveOk(r.archive_supported);
        }
      })
      .catch(e => {
        if (mounted.current) notify(e.message, true);
      });
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // Список оновлюється й після змін в інших частинах панелі (імпорт шаблону, конструктор) — вони змінюють templates.
  useEffect(() => {
    load();
  }, [templates]);
  const changed = async () => {
    await Promise.all([load(), refresh()]);
  };
  async function publish(t) {
    setBusyId(t.id);
    try {
      await api('/templates/' + t.id, { method: 'PUT', body: { is_published: !t.is_published } });
      await changed();
      notify(t.is_published ? `Шаблон «${t.name}» приховано з каталогу` : `Шаблон «${t.name}» опубліковано`);
    } catch (e) {
      notify(e.message, true);
    } finally {
      setBusyId('');
    }
  }
  async function restore(t) {
    setBusyId(t.id);
    try {
      await api('/templates/' + t.id + '/restore', { method: 'POST' });
      await changed();
      notify(
        `Шаблон «${t.name}» відновлено як чернетку. Підписки лишаються призупиненими — користувачі вмикають їх самостійно.`,
      );
    } catch (e) {
      notify(e.message, true);
    } finally {
      setBusyId('');
    }
  }
  const q = search.trim().toLowerCase();
  const shown = (items || []).filter(
    t =>
      (!q ||
        t.name.toLowerCase().includes(q) ||
        (t.description || '').toLowerCase().includes(q) ||
        (t.owner_email || '').toLowerCase().includes(q)) &&
      (!type || t.source_type === type) &&
      (status === 'all' || (status === 'active' ? !t.deleted_at : statusOf(t) === status)),
  );
  const close = () => setDialog(null);
  return (
    <div className="panel templates-manager">
      <div className="panel-header">
        <LayoutTemplate size={20} />
        <div>
          <h2>Шаблони</h2>
          <p>Перегляд, редагування, змінні, публікація та архів</p>
        </div>
      </div>
      {!archiveOk && (
        <p className="hint warning-line">
          Архівування недоступне, доки не застосовано міграцію БД (npm run db:migrate).
        </p>
      )}
      <div className="manager-filters">
        <label>
          Пошук
          <input
            type="search"
            placeholder="Назва, опис або власник"
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
        </label>
        <label>
          Тип
          <select value={type} onChange={e => setType(e.target.value)}>
            <option value="">Усі типи</option>
            {Object.entries(SOURCE_LABELS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <label>
          Статус
          <select value={status} onChange={e => setStatus(e.target.value)}>
            <option value="active">Активні</option>
            <option value="published">Опубліковані</option>
            <option value="draft">Чернетки</option>
            <option value="archived">В архіві</option>
            <option value="all">Усі</option>
          </select>
        </label>
      </div>
      {!items ? (
        <p className="hint">Завантаження шаблонів…</p>
      ) : !shown.length ? (
        <p className="hint">Шаблонів за цими умовами не знайдено.</p>
      ) : (
        <div className="table-scroll">
          <table className="data-table templates-table">
            <thead>
              <tr>
                <th>Шаблон</th>
                <th>Власник</th>
                <th>Тип</th>
                <th>Змінні</th>
                <th>Статус</th>
                <th>Змінено</th>
                <th>Дії</th>
              </tr>
            </thead>
            <tbody>
              {shown.map(t => {
                const st = statusOf(t),
                  vars = t.variables || [];
                return (
                  <tr key={t.id} data-template={t.name}>
                    <td data-label="Шаблон">
                      <strong className="cell-title">{t.name}</strong>
                      <small className="cell-sub">{t.description || 'Без опису'}</small>
                    </td>
                    <td className="cell-owner" data-label="Власник">
                      {t.owner_email || <span className="no-owner">Власника видалено</span>}
                    </td>
                    <td data-label="Тип">{SOURCE_LABELS[t.source_type]}</td>
                    <td data-label="Змінні">
                      {vars.length ? (
                        <>
                          {vars.slice(0, 4).map(v => (
                            <code key={v} className="tag-chip">
                              {'{{' + v + '}}'}
                            </code>
                          ))}
                          {vars.length > 4 && <small className="cell-sub">ще {vars.length - 4}</small>}
                        </>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td data-label="Статус">
                      <span className={'status-label status-' + st}>{STATUS_LABELS[st]}</span>
                      {t.active_subscriptions > 0 && (
                        <small className="cell-sub">підписок: {t.active_subscriptions}</small>
                      )}
                    </td>
                    <td data-label="Змінено">{shortDate(t.updated_at)}</td>
                    <td data-label="Дії" className="cell-actions">
                      <div className="row-actions">
                        <button className="tiny-action" onClick={() => setDialog({ kind: 'view', t })}>
                          Переглянути
                        </button>
                        {st === 'archived' ? (
                          <button
                            className="tiny-action"
                            disabled={busyId === t.id}
                            onClick={() => restore(t)}
                          >
                            {busyId === t.id ? 'Зачекайте…' : 'Відновити'}
                          </button>
                        ) : (
                          <>
                            <button className="tiny-action" onClick={() => setDialog({ kind: 'edit', t })}>
                              Редагувати
                            </button>
                            <button className="tiny-action" onClick={() => setDialog({ kind: 'tags', t })}>
                              Змінні
                            </button>
                            <button
                              className="tiny-action"
                              disabled={busyId === t.id}
                              onClick={() => publish(t)}
                            >
                              {busyId === t.id ? 'Зачекайте…' : t.is_published ? 'Приховати' : 'Опублікувати'}
                            </button>
                            {archiveOk && (
                              <button
                                className="tiny-action tiny-danger"
                                onClick={() => setDialog({ kind: 'archive', t })}
                              >
                                Видалити
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {dialog?.kind === 'view' && <TemplateView template={dialog.t} notify={notify} onClose={close} />}
      {dialog?.kind === 'edit' && (
        <TemplateEdit
          template={dialog.t}
          notify={notify}
          onClose={close}
          onSaved={changed}
          onOpenDesigner={id => {
            close();
            onOpenDesigner(id);
          }}
        />
      )}
      {dialog?.kind === 'tags' && (
        <Modal title="Змінні шаблону" onClose={close} wide>
          <TagSettings template={dialog.t} notify={notify} onClose={close} />
        </Modal>
      )}
      {dialog?.kind === 'archive' && (
        <ArchiveConfirm
          template={dialog.t}
          notify={notify}
          onClose={close}
          onDone={async () => {
            close();
            await changed();
          }}
        />
      )}
    </div>
  );
}
