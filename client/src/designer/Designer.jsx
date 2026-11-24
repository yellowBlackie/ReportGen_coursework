import { Check, LayoutTemplate, Plus, Trash2, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { api } from '../api.js';
import { Button } from '../components/common.jsx';
import { DraftPreviewPane, useBeforeUnload, useLeaveGuard } from '../components/draftPreview.jsx';
import { NotFound } from '../pages/NotFound.jsx';
import { ArchiveConfirm } from '../templates/TemplatesManager.jsx';

export const starterBlocks = [
  { type: 'heading', content: 'Мій новий звіт' },
  { type: 'text', content: 'Дата формування: {{date}}' },
  { type: 'variable', content: 'user', label: 'Підготовлено користувачем' },
  {
    type: 'table',
    columns: [
      { key: 'document_no', label: 'Документ' },
      { key: 'customer', label: 'Клієнт' },
      { key: 'amount', label: 'Сума, грн' },
    ],
  },
  { type: 'variable', content: 'grand_total', label: 'Сума, грн' },
];

// _id потрібен лише для React key і на сервер не передається.
export let localSeq = 0;

export const localId = () => 'l' + ++localSeq;

export const withIds = blocks =>
  (Array.isArray(blocks) ? blocks : []).map(b => ({
    ...b,
    _id: localId(),
    ...(b.type === 'table' ? { columns: (b.columns || []).map(c => ({ ...c, _id: localId() })) } : {}),
  }));

export const stripIds = blocks =>
  blocks.map(({ _id, ...b }) =>
    b.type === 'table' ? { ...b, columns: b.columns.map(({ _id, ...c }) => c) } : b,
  );

export const BLOCK_LABELS = {
  heading: 'Заголовок',
  text: 'Текст',
  variable: 'Змінне поле',
  table: 'Таблиця',
};

export const VAR_RE = /^[a-zA-Z_][a-zA-Z0-9_.]*$/;

export const DATA_COLUMNS = [
  ['document_no', 'Номер документа'],
  ['customer', 'Клієнт'],
  ['department', 'Підрозділ'],
  ['amount', 'Сума'],
  ['sold_at', 'Дата продажу'],
];

export const KNOWN_VARS = [
  ['date', 'Дата формування'],
  ['user', 'Email користувача'],
  ['grand_total', 'Загальна сума'],
  ['total_count', 'Кількість записів'],
  ['row_count', 'Рядків у таблиці'],
  ['period_start', 'Початок періоду'],
  ['period_end', 'Кінець періоду'],
  ['department', 'Підрозділ (фільтр)'],
  ['date_from', 'Дата початку (фільтр)'],
  ['date_to', 'Дата кінця (фільтр)'],
];

export const newBlock = type => ({
  _id: localId(),
  type,
  ...(type === 'table'
    ? {
        columns: [
          { _id: localId(), key: 'document_no', label: 'Документ' },
          { _id: localId(), key: 'amount', label: 'Сума' },
        ],
      }
    : type === 'variable'
      ? { content: 'date', label: 'Дата' }
      : { content: type === 'heading' ? 'Заголовок' : 'Введіть текст…' }),
});

export const moveItem = (list, i, d) => {
  const j = i + d;
  if (j < 0 || j >= list.length) return list;
  const next = [...list];
  [next[i], next[j]] = [next[j], next[i]];
  return next;
};

// Ті самі правила, що й validateBlocks на сервері; ключі збігаються з field у відповіді сервера.
export function validateDraft(name, blocks) {
  const e = {};
  if (!name.trim()) e.name = 'Введіть назву шаблону';
  else if (name.length > 180) e.name = 'Назва — до 180 символів';
  if (blocks.length > 40) e.blocks = 'Не більше 40 блоків';
  blocks.forEach((b, i) => {
    const at = `Блок ${i + 1}`,
      f = `blocks.${i}`;
    if (String(b.content || '').length > 4000) e[f] = `${at}: завеликий текст (максимум 4000 символів)`;
    if (String(b.label || '').length > 200) e[f] = `${at}: підпис — до 200 символів`;
    if (b.type === 'variable' && !VAR_RE.test(String(b.content || '')))
      e[f] = `${at}: недопустима змінна — у назві лише латинські літери, цифри, «_» і «.», не з цифри`;
    if (b.type === 'table') {
      if (!b.columns.length || b.columns.length > 12)
        e[f] = `${at}: таблиця повинна мати від 1 до 12 колонок`;
      b.columns.forEach((c, j) => {
        if (!VAR_RE.test(String(c.key || '')))
          e[`${f}.columns.${j}`] =
            `${at}, колонка ${j + 1}: недопустимий ключ даних — лише латинські літери, цифри, «_» і «.», не з цифри`;
        else if (String(c.label || '').length > 200)
          e[`${f}.columns.${j}`] = `${at}, колонка ${j + 1}: підпис — до 200 символів`;
      });
    }
  });
  return e;
}

export const blockErrors = (errors, i) =>
  Object.entries(errors)
    .filter(([k]) => k === `blocks.${i}` || k.startsWith(`blocks.${i}.`))
    .map(([, v]) => v);

export function ColumnsEditor({ block, errors, index, onChange }) {
  const cols = block.columns;
  const set = (j, patch) => onChange(cols.map((c, n) => (n === j ? { ...c, ...patch } : c)));
  return (
    <div className="columns-editor">
      <div className="columns-head" aria-hidden="true">
        <span>Підпис колонки</span>
        <span>Ключ даних</span>
        <span />
      </div>
      {cols.map((c, j) => {
        const err = errors[`blocks.${index}.columns.${j}`];
        return (
          <div className={'column-row' + (err ? ' column-row-invalid' : '')} key={c._id}>
            <input
              aria-label={`Підпис колонки ${j + 1}`}
              value={c.label || ''}
              maxLength={200}
              onChange={e => set(j, { label: e.target.value })}
            />
            <input
              aria-label={`Ключ даних колонки ${j + 1}`}
              list="rg-data-columns"
              value={c.key || ''}
              spellCheck="false"
              className={err ? 'field-invalid' : undefined}
              aria-invalid={err ? 'true' : undefined}
              onChange={e => set(j, { key: e.target.value.trim() })}
            />
            <div className="row-tools">
              <button
                type="button"
                aria-label={`Колонку ${j + 1} вгору`}
                disabled={j === 0}
                onClick={() => onChange(moveItem(cols, j, -1))}
              >
                ↑
              </button>
              <button
                type="button"
                aria-label={`Колонку ${j + 1} вниз`}
                disabled={j === cols.length - 1}
                onClick={() => onChange(moveItem(cols, j, 1))}
              >
                ↓
              </button>
              <button
                type="button"
                aria-label={`Видалити колонку ${j + 1}`}
                disabled={cols.length === 1}
                onClick={() => onChange(cols.filter((_, n) => n !== j))}
              >
                <X size={14} />
              </button>
            </div>
          </div>
        );
      })}
      <button
        type="button"
        className="tiny-action"
        disabled={cols.length >= 12}
        onClick={() => onChange([...cols, { _id: localId(), key: 'customer', label: 'Нова колонка' }])}
      >
        <Plus size={12} /> Додати колонку
      </button>
      <span className="hint columns-hint">
        До 12 колонок. Ключ — поле рядка даних: {DATA_COLUMNS.map(([k]) => k).join(', ')}.
      </span>
    </div>
  );
}

export function BlockEditor({ b, i, count, errors, onChange, onMove, onRemove }) {
  const errs = blockErrors(errors, i),
    own = errors[`blocks.${i}`];
  return (
    <div
      className={'builder-block' + (errs.length ? ' block-invalid' : '')}
      id={'block-' + b._id}
      data-block-index={i}
    >
      <div className="block-top">
        <span>
          {i + 1}. {BLOCK_LABELS[b.type] || b.type}
        </span>
        <div>
          <button
            type="button"
            aria-label={`Блок ${i + 1} вгору`}
            disabled={i === 0}
            onClick={() => onMove(-1)}
          >
            ↑
          </button>
          <button
            type="button"
            aria-label={`Блок ${i + 1} вниз`}
            disabled={i === count - 1}
            onClick={() => onMove(1)}
          >
            ↓
          </button>
          <button type="button" aria-label={`Прибрати блок ${i + 1}`} onClick={onRemove}>
            <Trash2 size={15} />
          </button>
        </div>
      </div>
      {b.type === 'heading' && (
        <label>
          Текст заголовка
          <input
            value={b.content || ''}
            maxLength={4000}
            onChange={e => onChange({ content: e.target.value })}
          />
        </label>
      )}
      {b.type === 'text' && (
        <label>
          Текст (можна вставляти теги, напр. {'{{date}}'})
          <textarea
            rows={3}
            value={b.content || ''}
            maxLength={4000}
            onChange={e => onChange({ content: e.target.value })}
          />
        </label>
      )}
      {b.type === 'variable' && (
        <div className="variable-fields">
          <label>
            Назва змінної
            <input
              list="rg-known-vars"
              spellCheck="false"
              value={b.content || ''}
              className={own ? 'field-invalid' : undefined}
              aria-invalid={own ? 'true' : undefined}
              onChange={e => onChange({ content: e.target.value.trim() })}
            />
          </label>
          <label>
            Підпис
            <input
              value={b.label || ''}
              maxLength={200}
              onChange={e => onChange({ label: e.target.value })}
            />
          </label>
        </div>
      )}
      {b.type === 'table' && (
        <ColumnsEditor block={b} errors={errors} index={i} onChange={columns => onChange({ columns })} />
      )}
      {errs.map(m => (
        <p key={m} className="field-error" role="alert">
          {m}
        </p>
      ))}
    </div>
  );
}

// Новий екземпляр для кожної адреси (key у App): /designer — новий шаблон, /designer/:id — наявний.
export function Designer({ user, templates, refresh, notify, initialId = '', setLeaveGuard }) {
  const navigate = useNavigate();
  const [name, setName] = useState('Новий шаблон звіту'),
    [description, setDescription] = useState(''),
    [blocks, setBlocks] = useState(() => withIds(starterBlocks)),
    [publish, setPublish] = useState(false),
    [editing, setEditing] = useState(''),
    [busy, setBusy] = useState(false),
    [deleting, setDeleting] = useState(null),
    [loadError, setLoadError] = useState('');
  const [errors, setErrors] = useState({}),
    [removed, setRemoved] = useState(null);
  const wide = useMediaQuery('(min-width: 1200px)');
  const [view, setView] = useState(() =>
    window.matchMedia?.('(min-width: 1200px)').matches ? 'split' : 'edit',
  );
  const shownView = view === 'split' && !wide ? 'edit' : view;
  const own = templates.filter(
    t => t.source_type === 'builder' && (user.role === 'admin' || t.owner_id === user.id),
  );
  const snapshot = () => JSON.stringify({ name, description, blocks: stripIds(blocks), publish });
  const baseline = useRef(''),
    current = useRef('');
  current.current = snapshot();
  if (!baseline.current) baseline.current = current.current;
  const dirty = current.current !== baseline.current;
  useBeforeUnload(dirty);
  // Порівняння знімків, а не значення dirty з останнього рендеру: після markSaved() перехід
  // одразу дозволений.
  useLeaveGuard(setLeaveGuard, () => current.current !== baseline.current);
  const markSaved = () => {
    baseline.current = current.current;
  };
  function update(i, patch) {
    setBlocks(old => old.map((b, n) => (n === i ? { ...b, ...patch } : b)));
  }
  useEffect(() => {
    if (!initialId) return;
    // Відповідь, що надійшла після виходу з конструктора, стан не змінює.
    let active = true;
    api('/templates/' + initialId)
      .then(({ template }) => {
        if (!active) return;
        // Сервер дозволяє читати опубліковані чужі шаблони, але редагувати в конструкторі можна
        // лише власні (адміністратор — будь-які) і лише створені в конструкторі.
        if (template.source_type !== 'builder' || (user.role !== 'admin' && template.owner_id !== user.id)) {
          setLoadError('Цей шаблон не можна редагувати в конструкторі.');
          return;
        }
        const loaded = withIds(template.blocks);
        setName(template.name);
        setDescription(template.description || '');
        setBlocks(loaded);
        setPublish(template.is_published);
        setEditing(template.id);
        baseline.current = JSON.stringify({
          name: template.name,
          description: template.description || '',
          blocks: stripIds(loaded),
          publish: template.is_published,
        });
      })
      .catch(e => {
        if (active) setLoadError(e.message);
      });
    return () => {
      active = false;
    };
  }, [initialId]);
  const current_ = own.find(t => t.id === editing);
  const canDelete =
    !!current_ && (user.role === 'admin' || (current_.owner_id === user.id && !current_.is_published));
  const focusFirstError = errs => {
    const k = Object.keys(errs).find(x => x.startsWith('blocks.'));
    if (k) {
      const i = Number(k.split('.')[1]);
      document
        .querySelector(`[data-block-index="${i}"]`)
        ?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  };
  async function save() {
    const errs = validateDraft(name, blocks);
    setErrors(errs);
    if (Object.keys(errs).length) {
      notify(Object.values(errs)[0], true);
      if (shownView === 'preview') setView('edit');
      focusFirstError(errs);
      return;
    }
    setBusy(true);
    try {
      const data = { name, description, blocks: stripIds(blocks), is_published: publish };
      if (editing) await api('/templates/' + editing, { method: 'PUT', body: data });
      else await api('/templates', { method: 'POST', body: data });
      markSaved();
      await refresh();
      notify('Шаблон збережено');
      navigate('/');
    } catch (e) {
      if (e.field) {
        setErrors({ [e.field]: e.message });
        focusFirstError({ [e.field]: e.message });
      }
      notify(e.message, true);
    } finally {
      setBusy(false);
    }
  }
  const add = type => {
    const b = newBlock(type);
    setBlocks(old => [...old, b]);
    setTimeout(
      () =>
        document.getElementById('block-' + b._id)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }),
      50,
    );
  };
  function remove(i) {
    const b = blocks[i];
    setRemoved({ block: b, index: i });
    setBlocks(old => old.filter(x => x._id !== b._id));
    setErrors({});
  }
  function undoRemove() {
    if (!removed) return;
    setBlocks(old => {
      const next = [...old];
      next.splice(Math.min(removed.index, next.length), 0, removed.block);
      return next;
    });
    setRemoved(null);
  }
  // Некоректну чернетку не надсилаємо — показується помилка блоку.
  const draftErrors = validateDraft(name || ' ', blocks);
  const payload = Object.keys(draftErrors).length
    ? null
    : { ...(editing ? { template_id: editing } : {}), name, blocks: stripIds(blocks) };
  const previewVisible = shownView !== 'edit';
  const tabs = [['edit', 'Редагування'], ...(wide ? [['split', 'Поруч']] : []), ['preview', 'Перегляд']];
  if (loadError) return <NotFound title="Шаблон недоступний" text={loadError} />;
  return (
    <>
      <div className="page-intro">
        <div>
          <div className="eyebrow">ІНСТРУМЕНТИ РОЗРОБКИ</div>
          <h1>Конструктор шаблонів</h1>
          <p>
            Створюйте форми документів без коду: текст, таблиці та змінні поля. Перегляд оновлюється під час
            редагування — без збереження.
          </p>
        </div>
        <div className="intro-actions">
          {dirty && (
            <span className="unsaved-pill" role="status">
              Є незбережені зміни
            </span>
          )}
          {canDelete && (
            <Button danger secondary icon={Trash2} onClick={() => setDeleting(current_)}>
              Видалити шаблон
            </Button>
          )}
          <Button icon={Check} loading={busy} onClick={save}>
            Зберегти шаблон
          </Button>
        </div>
        {deleting && (
          <ArchiveConfirm
            template={deleting}
            notify={notify}
            onClose={() => setDeleting(null)}
            onDone={async () => {
              setDeleting(null);
              await refresh();
              // Шаблон видалено свідомо, тож його незбережені зміни підтвердження не потребують.
              markSaved();
              navigate('/designer', { replace: true });
            }}
          />
        )}
      </div>
      <datalist id="rg-data-columns">
        {DATA_COLUMNS.map(([k, l]) => (
          <option key={k} value={k}>
            {l}
          </option>
        ))}
      </datalist>
      <datalist id="rg-known-vars">
        {KNOWN_VARS.map(([k, l]) => (
          <option key={k} value={k}>
            {l}
          </option>
        ))}
      </datalist>
      <div className="builder-layout">
        <div className="panel builder-sidebar">
          <h2>Параметри шаблону</h2>
          <label>
            Назва
            <input
              value={name}
              onChange={e => {
                setName(e.target.value);
                setErrors(x => {
                  const n = { ...x };
                  delete n.name;
                  return n;
                });
              }}
              maxLength={180}
              className={errors.name ? 'field-invalid' : undefined}
              aria-invalid={errors.name ? 'true' : undefined}
            />
            {errors.name && (
              <small className="field-error" role="alert">
                {errors.name}
              </small>
            )}
          </label>
          <label>
            Опис
            <textarea
              rows="3"
              value={description}
              maxLength={2000}
              onChange={e => setDescription(e.target.value)}
            />
          </label>
          <label>
            {user.role === 'admin' ? 'Редагувати шаблон' : 'Редагувати свій шаблон'}
            <select
              value={editing}
              onChange={e => navigate(e.target.value ? '/designer/' + e.target.value : '/designer')}
            >
              <option value="">Новий шаблон</option>
              {own.map(t => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </label>
          {user.role === 'admin' && (
            <label className="checkbox-line">
              <input type="checkbox" checked={publish} onChange={e => setPublish(e.target.checked)} />{' '}
              Опублікувати у каталозі
            </label>
          )}
          <div className="divider-line" />
          <h3>Додати елемент</h3>
          <div className="block-buttons">
            <button type="button" onClick={() => add('heading')}>
              <Plus size={16} /> Заголовок
            </button>
            <button type="button" onClick={() => add('text')}>
              <Plus size={16} /> Текстовий блок
            </button>
            <button type="button" onClick={() => add('variable')}>
              <Plus size={16} /> Змінна
            </button>
            <button type="button" onClick={() => add('table')} disabled={blocks.length >= 40}>
              <Plus size={16} /> Таблиця
            </button>
          </div>
          <p className="hint">
            Блоків: {blocks.length} з 40. Змінні: <code>{'{{date}}'}</code>, <code>{'{{user}}'}</code>,{' '}
            <code>{'{{grand_total}}'}</code> або власні (напр. <code>{'{{manager_name}}'}</code> — стане полем
            форми). Таблиця виводить дані з БД.
          </p>
        </div>
        <div className="panel builder-workspace">
          <div className="builder-tabs" role="tablist" aria-label="Режим конструктора">
            {tabs.map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={shownView === id}
                onClick={() => setView(id)}
              >
                {label}
              </button>
            ))}
          </div>
          <div className={'builder-panes builder-panes-' + shownView}>
            <div className="builder-canvas" hidden={shownView === 'preview'}>
              <div className="panel-header">
                <LayoutTemplate size={19} />
                <div>
                  <h2>Структура документа</h2>
                  <p>Редагуйте вміст блоків і змінюйте їх порядок</p>
                </div>
              </div>
              {removed && (
                <div className="undo-bar" role="status">
                  Блок «{BLOCK_LABELS[removed.block.type]}» прибрано.{' '}
                  <button type="button" className="plain-link" onClick={undoRemove}>
                    Повернути
                  </button>
                </div>
              )}
              <div className="document-canvas">
                {blocks.map((b, i) => (
                  <BlockEditor
                    key={b._id}
                    b={b}
                    i={i}
                    count={blocks.length}
                    errors={{ ...draftErrors, ...errors }}
                    onChange={patch => update(i, patch)}
                    onMove={d => setBlocks(old => moveItem(old, i, d))}
                    onRemove={() => remove(i)}
                  />
                ))}
                {!blocks.length && <p className="hint">Додайте перший блок ліворуч.</p>}
              </div>
            </div>
            <div className="builder-preview" hidden={!previewVisible}>
              {!payload && (
                <p className="draft-error" role="alert">
                  Перегляд недоступний, доки є помилки: {Object.values(draftErrors)[0]}
                </p>
              )}
              <DraftPreviewPane payload={payload} active={previewVisible} notify={notify} />
            </div>
          </div>
        </div>
      </div>
    </>
  );
}

export function useMediaQuery(query) {
  const get = () =>
    typeof window !== 'undefined' && window.matchMedia ? window.matchMedia(query).matches : false;
  const [match, setMatch] = useState(get);
  useEffect(() => {
    if (!window.matchMedia) return;
    const m = window.matchMedia(query);
    const h = () => setMatch(m.matches);
    h();
    m.addEventListener?.('change', h);
    return () => m.removeEventListener?.('change', h);
  }, [query]);
  return match;
}
