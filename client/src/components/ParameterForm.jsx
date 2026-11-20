// ---- Динамічна форма параметрів ----
// Поля форми надходять із GET /api/templates/:id/parameters і залежать від тегів шаблону та налаштувань адміністратора.
// Перевірка на клієнті лише пришвидшує відгук: сервер повторно перевіряє всі значення.
export const isValidDate = s => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number),
    t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
};

export function validateParams(fields, values) {
  const errors = {};
  for (const f of fields) {
    const v = String(values[f.key] ?? '').trim();
    if (!v) {
      if (f.required) errors[f.key] = `Заповніть поле «${f.label}»`;
      continue;
    }
    const max = f.key === 'customer' && f.kind === 'filter' ? 120 : 500;
    if (f.type === 'text' && v.length > max) errors[f.key] = `Поле «${f.label}»: не довше ${max} символів`;
    if (f.type === 'number' && !/^-?\d{1,15}(?:[.,]\d{1,6})?$/.test(v))
      errors[f.key] = `Поле «${f.label}» має бути числом`;
    if (f.type === 'date' && !isValidDate(v)) errors[f.key] = `Поле «${f.label}»: введіть коректну дату`;
    if (f.type === 'select' && !f.options.includes(v))
      errors[f.key] = `Поле «${f.label}»: оберіть значення зі списку`;
  }
  const from = values.date_from,
    to = values.date_to;
  if (
    !errors.date_from &&
    !errors.date_to &&
    from &&
    to &&
    fields.some(f => f.key === 'date_from') &&
    from > to
  )
    errors.date_from = 'Дата початку пізніше дати кінця';
  return errors;
}

export function ParameterForm({ fields, values, errors, onChange }) {
  if (!fields.length) return <p className="hint">Цей шаблон не потребує параметрів.</p>;
  return (
    <div className="field-grid">
      {fields.map(f => {
        const id = 'param-' + f.key,
          err = errors[f.key];
        const common = {
          id,
          value: values[f.key] ?? '',
          onChange: e => onChange(f.key, e.target.value),
          'aria-invalid': err ? 'true' : undefined,
          'aria-describedby': err ? id + '-error' : undefined,
          className: err ? 'field-invalid' : undefined,
        };
        const control =
          f.type === 'select' ? (
            <select {...common}>
              <option value="">
                {f.required ? '— Оберіть значення —' : f.kind === 'filter' ? 'Усі' : 'Не вказано'}
              </option>
              {f.options.map(o => (
                <option key={o} value={o}>
                  {o}
                </option>
              ))}
            </select>
          ) : f.type === 'date' ? (
            <input type="date" {...common} />
          ) : f.type === 'number' ? (
            <input type="text" inputMode="decimal" placeholder="Число" {...common} />
          ) : (
            <input
              type="text"
              maxLength={f.key === 'customer' && f.kind === 'filter' ? 120 : 500}
              {...common}
            />
          );
        return (
          <label key={f.key} htmlFor={id} className={f.type === 'date' ? '' : 'full-width'}>
            <span className="param-label">
              {f.label}
              {f.required && (
                <b className="required-mark" aria-hidden="true">
                  {' '}
                  *
                </b>
              )}
              <small className="tag-hint">{'{{' + f.key + '}}'}</small>
            </span>
            {control}
            {err && (
              <small id={id + '-error'} className="field-error" role="alert">
                {err}
              </small>
            )}
          </label>
        );
      })}
    </div>
  );
}
