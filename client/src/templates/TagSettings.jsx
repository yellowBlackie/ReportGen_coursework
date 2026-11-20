import { Check, SlidersHorizontal } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { Button } from '../components/common.jsx';

// ---- Налаштування змінних тегів шаблону (адміністратор) ----
// Ключ тегу не змінюється (він збігається з текстом шаблону); налаштовуються підпис, тип, обов'язковість і значення.
export function TagSettings({ template, notify, onClose }) {
  const [info, setInfo] = useState(null),
    [draft, setDraft] = useState({}),
    [busy, setBusy] = useState(false);
  const toDraft = r =>
    Object.fromEntries(
      r.fields.map(f => [
        f.key,
        {
          label: f.label,
          type: f.type,
          required: f.required,
          hidden: !!f.hidden,
          source: f.source || 'manual',
          optionsText: (f.source === 'manual' ? f.options : []).join('\n'),
        },
      ]),
    );
  useEffect(() => {
    let active = true;
    api('/templates/' + template.id + '/parameters')
      .then(r => {
        if (active) {
          setInfo(r);
          setDraft(toDraft(r));
        }
      })
      .catch(e => {
        if (active) notify(e.message, true);
      });
    return () => {
      active = false;
    };
  }, [template.id]);
  const set = (key, patch) => setDraft(d => ({ ...d, [key]: { ...d[key], ...patch } }));
  async function save() {
    setBusy(true);
    try {
      const fields = {};
      for (const f of info.fields) {
        const d = draft[f.key],
          o = { label: d.label, required: d.required && !d.hidden };
        if (f.kind === 'filter') o.hidden = d.hidden;
        else {
          o.type = d.type;
          if (d.type === 'select') {
            o.source = d.source;
            if (d.source === 'manual')
              o.options = d.optionsText
                .split('\n')
                .map(x => x.trim())
                .filter(Boolean);
          }
        }
        fields[f.key] = o;
      }
      const r = await api('/templates/' + template.id + '/parameters', { method: 'PUT', body: { fields } });
      setInfo(r);
      setDraft(toDraft(r));
      notify('Налаштування змінних збережено');
    } catch (e) {
      notify(e.message, true);
    } finally {
      setBusy(false);
    }
  }
  const typeLabel = id => info?.types.find(t => t.id === id)?.label || id;
  return (
    <div className="panel tag-settings">
      <div className="panel-header">
        <SlidersHorizontal size={20} />
        <div>
          <h2>Змінні шаблону «{template.name}»</h2>
          <p>Підписи, типи та значення полів, які користувач заповнює перед генерацією</p>
        </div>
        <button className="tiny-action tag-close" onClick={onClose}>
          Закрити
        </button>
      </div>
      {!info ? (
        <p className="hint">Завантаження…</p>
      ) : (
        <>
          {info.fields.length ? (
            <div className="table-scroll">
              <table className="data-table tag-table">
                <thead>
                  <tr>
                    <th>Тег</th>
                    <th>Підпис для користувача</th>
                    <th>Тип</th>
                    <th>Значення</th>
                    <th>Обов'язкове</th>
                    <th>Приховати</th>
                  </tr>
                </thead>
                <tbody>
                  {info.fields.map(f => {
                    const d = draft[f.key] || {};
                    return (
                      <tr key={f.key}>
                        <td>
                          <code>{'{{' + f.key + '}}'}</code>
                          <small className="tag-kind">
                            {f.kind === 'filter' ? 'фільтр даних' : 'поле користувача'}
                          </small>
                        </td>
                        <td>
                          <input
                            aria-label={'Підпис ' + f.key}
                            value={d.label || ''}
                            maxLength={100}
                            onChange={e => set(f.key, { label: e.target.value })}
                          />
                        </td>
                        <td>
                          {f.kind === 'filter' ? (
                            <span className="tag-fixed">{typeLabel(f.type)}</span>
                          ) : (
                            <select
                              aria-label={'Тип ' + f.key}
                              value={d.type}
                              onChange={e => set(f.key, { type: e.target.value })}
                            >
                              {info.types.map(t => (
                                <option key={t.id} value={t.id}>
                                  {t.label}
                                </option>
                              ))}
                            </select>
                          )}
                        </td>
                        <td>
                          {f.kind === 'filter' ? (
                            <span className="tag-fixed">
                              {f.source
                                ? info.sources.find(s => s.id === f.source)?.label
                                : f.type === 'date'
                                  ? 'Календар'
                                  : 'Вільний текст'}
                            </span>
                          ) : d.type === 'select' ? (
                            <>
                              <select
                                aria-label={'Джерело ' + f.key}
                                value={d.source}
                                onChange={e => set(f.key, { source: e.target.value })}
                              >
                                {info.sources.map(s => (
                                  <option key={s.id} value={s.id}>
                                    {s.label}
                                  </option>
                                ))}
                              </select>
                              {d.source === 'manual' && (
                                <textarea
                                  aria-label={'Значення ' + f.key}
                                  rows="3"
                                  placeholder="По одному значенню в рядку"
                                  value={d.optionsText}
                                  onChange={e => set(f.key, { optionsText: e.target.value })}
                                />
                              )}
                            </>
                          ) : (
                            <span className="tag-fixed">—</span>
                          )}
                        </td>
                        <td>
                          <input
                            type="checkbox"
                            aria-label={"Обов'язкове " + f.key}
                            checked={!!d.required && !d.hidden}
                            disabled={d.hidden}
                            onChange={e => set(f.key, { required: e.target.checked })}
                          />
                        </td>
                        <td>
                          {f.kind === 'filter' ? (
                            <input
                              type="checkbox"
                              aria-label={'Приховати ' + f.key}
                              checked={!!d.hidden}
                              onChange={e => set(f.key, { hidden: e.target.checked })}
                            />
                          ) : (
                            '—'
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="hint">У шаблоні немає тегів, які заповнює користувач.</p>
          )}
          {!!info.system.length && (
            <p className="hint">
              Системні теги (обчислюються автоматично):{' '}
              {info.system.map(s => (
                <code key={s.key} title={s.description}>
                  {'{{' + s.key + '}}'}
                </code>
              ))}
            </p>
          )}
          {!!info.loopFields.length && (
            <p className="hint">
              Поля рядків таблиці (з бази даних):{' '}
              {info.loopFields.map(k => (
                <code key={k}>{'{{' + k + '}}'}</code>
              ))}
            </p>
          )}
          {!!info.unsupported.length && (
            <p className="hint">
              Не використовуються як поля форми:{' '}
              {info.unsupported.map(k => (
                <code key={k}>{'{{' + k + '}}'}</code>
              ))}
            </p>
          )}
          {!!info.fields.length && (
            <Button icon={Check} loading={busy} onClick={save}>
              Зберегти налаштування
            </Button>
          )}
        </>
      )}
    </div>
  );
}
