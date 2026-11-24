import { ArrowRight, Download, FilePlus, FileText, LayoutTemplate, Plus, Search } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { shortDate } from '../api.js';
import { Button, iconFor } from '../components/common.jsx';

// Кожне слово запиту має трапитися в назві або описі (без урахування регістру).
const matches = (t, words) => {
  const text = `${t.name} ${t.description || ''}`.toLocaleLowerCase('uk');
  return words.every(w => text.includes(w));
};

export function Catalog({ user, templates }) {
  const navigate = useNavigate();
  const createTemplate = () => navigate('/designer');
  const [query, setQuery] = useState('');
  const words = query.toLocaleLowerCase('uk').split(/\s+/).filter(Boolean);
  // Індекс у повному списку зберігається, щоб колір картки не змінювався під час пошуку.
  const shown = templates.map((t, i) => [t, i]).filter(([t]) => matches(t, words));
  return (
    <>
      <div className="page-intro">
        <div>
          <div className="eyebrow">ВАШІ ДОКУМЕНТИ</div>
          <h1>Каталог шаблонів</h1>
          <p>Оберіть потрібний шаблон і сформуйте документ за власними параметрами.</p>
        </div>
        <Button icon={Plus} onClick={createTemplate}>
          Створити шаблон
        </Button>
      </div>
      <div className="metrics">
        <div className="metric">
          <span>Доступні шаблони</span>
          <strong>{templates.length}</strong>
          <LayoutTemplate size={24} />
        </div>
        <div className="metric">
          <span>Ваші шаблони</span>
          <strong>{templates.filter(t => t.owner_id === user.id).length}</strong>
          <FileText size={24} />
        </div>
        <div className="metric">
          <span>Формат експорту</span>
          <strong>PDF</strong>
          <Download size={24} />
        </div>
      </div>
      <div className="section-title">
        <h2>Доступні форми звітів</h2>
        <span>
          {words.length ? `Знайдено ${shown.length} з ${templates.length}` : `${templates.length} шаблонів`}
        </span>
      </div>
      {templates.length > 0 && (
        <label className="catalog-search">
          <Search size={17} aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="Пошук шаблону…"
            aria-label="Пошук шаблону за назвою або описом"
          />
        </label>
      )}
      <div className="template-grid">
        {shown.map(([t, i]) => (
          <article className="template-card" key={t.id}>
            <div className={'template-icon tone-' + (i % 4)}>{iconFor(t.source_type)}</div>
            <div className="template-meta">
              {t.source_type === 'builder' ? 'Візуальний конструктор' : t.source_type.toUpperCase()}
              {t.is_published ? (
                <span className="published">Опубліковано</span>
              ) : (
                <span className="draft">Особистий</span>
              )}
            </div>
            <h3>{t.name}</h3>
            <p>{t.description || 'Шаблон для підготовки структурованого звіту.'}</p>
            <div className="template-footer">
              <Link to={`/templates/${t.id}/generate`}>
                Відкрити шаблон <ArrowRight size={16} />
              </Link>
              <span>{shortDate(t.updated_at)}</span>
            </div>
          </article>
        ))}
        {templates.length > 0 && !shown.length && (
          <div className="empty-state catalog-no-results" role="status">
            <Search size={34} />
            <h3>Нічого не знайдено</h3>
            <p>За запитом «{query.trim()}» немає шаблонів. Змініть запит або очистіть пошук.</p>
            <Button secondary onClick={() => setQuery('')}>
              Очистити пошук
            </Button>
          </div>
        )}
        {!templates.length && (
          <div className="empty-state">
            <FilePlus size={34} />
            <h3>Немає доступних шаблонів</h3>
            <p>Створіть свій у конструкторі або попросіть адміністратора опублікувати шаблон.</p>
            <Button icon={Plus} onClick={createTemplate}>
              Створити
            </Button>
          </div>
        )}
      </div>
    </>
  );
}
