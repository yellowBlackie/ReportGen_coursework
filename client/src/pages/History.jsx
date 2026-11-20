import { useEffect, useState } from 'react';
import { api, shortDate } from '../api.js';

export function History({ notify }) {
  const [items, setItems] = useState([]);
  useEffect(() => {
    let active = true;
    api('/reports')
      .then(r => {
        if (active) setItems(r.reports);
      })
      .catch(e => {
        if (active) notify(e.message, true);
      });
    return () => {
      active = false;
    };
  }, []);
  return (
    <>
      <div className="page-intro">
        <div>
          <div className="eyebrow">АРХІВ</div>
          <h1>Історія звітів</h1>
          <p>Журнал згенерованих документів та час створення.</p>
        </div>
      </div>
      <div className="panel">
        {items.map(r => (
          <div className="simple-row" key={r.id}>
            <span>
              <strong>
                {r.template_name || 'Видалений шаблон'}
                {r.template_archived && <span className="archived-label">шаблон в архіві</span>}
              </strong>
              <small>{r.filename}</small>
            </span>
            <span>{shortDate(r.created_at)}</span>
          </div>
        ))}
        {!items.length && (
          <p className="hint">Поки немає згенерованих звітів. Поверніться в каталог і сформуйте PDF.</p>
        )}
      </div>
    </>
  );
}
