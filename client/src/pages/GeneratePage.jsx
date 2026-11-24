import { ArrowLeft, CalendarClock, Download, FileText, Grid2X2, SlidersHorizontal } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import { api } from '../api.js';
import { Button, SheetPreview } from '../components/common.jsx';
import { ParameterForm, validateParams } from '../components/ParameterForm.jsx';
import { SubscriptionForm, kyivDateTime } from '../subscriptions/Subscriptions.jsx';
import { NotFound } from './NotFound.jsx';

// Адреса /templates/:id/generate: шаблон і його параметри завантажуються за ID з адреси, тому
// сторінка працює і після оновлення (F5), і за прямим посиланням. Доступ перевіряє сервер:
// для чужого неопублікованого, архівного чи неіснуючого шаблону він повертає помилку.
export function GeneratePage({ templates, notify }) {
  const { id } = useParams();
  const [loaded, setLoaded] = useState(null);
  useEffect(() => {
    // Відповідь для попереднього шаблону або після виходу зі сторінки ігнорується.
    let active = true;
    setLoaded(null);
    Promise.all([api('/templates/' + id), api('/templates/' + id + '/parameters')])
      .then(([{ template }, { fields }]) => active && setLoaded({ template, fields }))
      .catch(e => active && setLoaded({ error: e.message }));
    return () => {
      active = false;
    };
  }, [id]);
  if (!loaded)
    return (
      <p className="text-muted" role="status">
        Завантаження шаблону…
      </p>
    );
  if (loaded.error) return <NotFound title="Шаблон недоступний" text={loaded.error} />;
  return (
    <GenerateForm template={loaded.template} fields={loaded.fields} templates={templates} notify={notify} />
  );
}

// Під час завантаження іншого шаблону форма прихована, тож її стан між шаблонами не переноситься.
function GenerateForm({ template, fields, templates, notify }) {
  const [parameters, setParameters] = useState({}),
    [preview, setPreview] = useState(''),
    [busy, setBusy] = useState(false),
    [fieldErrors, setFieldErrors] = useState({}),
    [previewMode, setPreviewMode] = useState('html'),
    [pdfUrl, setPdfUrl] = useState(''),
    [previewParams, setPreviewParams] = useState(''),
    [subForm, setSubForm] = useState(false);
  useEffect(
    () => () => {
      if (pdfUrl) URL.revokeObjectURL(pdfUrl);
    },
    [pdfUrl],
  );
  // Запит, що завершився після переходу в інший розділ, не показує там помилку цієї сторінки.
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  // Помилка сервера з field підсвічує відповідне поле.
  const checkForm = () => {
    const errs = validateParams(fields, parameters);
    setFieldErrors(errs);
    if (Object.keys(errs).length) {
      notify(Object.values(errs)[0], true);
      return false;
    }
    return true;
  };
  const formError = e => {
    if (!active.current) return;
    if (e.field) setFieldErrors(f => ({ ...f, [e.field]: e.message }));
    notify(e.message, true);
  };
  const changeParam = (key, value) => {
    setParameters(p => ({ ...p, [key]: value }));
    setFieldErrors(f => {
      if (!f[key] && !(key === 'date_to' && f.date_from)) return f;
      const n = { ...f };
      delete n[key];
      if (key === 'date_to') delete n.date_from;
      return n;
    });
  };
  async function runPreview() {
    if (!checkForm()) return;
    setBusy(true);
    try {
      const r = await api('/templates/' + template.id + '/preview', { method: 'POST', body: { parameters } });
      if (!active.current) return;
      notify.clearError();
      setPreview(r.html);
      setPreviewMode('html');
      setPreviewParams(JSON.stringify(parameters));
      if (r.meta?.truncated)
        notify(
          `Показано перші ${r.meta.shown_count} з ${r.meta.total_count} записів. Підсумок розраховано за всіма записами.`,
        );
    } catch (e) {
      formError(e);
    } finally {
      setBusy(false);
    }
  }
  // Справжній PDF — лише за явним натисканням, без автооновлення.
  async function pdfPreview() {
    if (!checkForm()) return;
    setBusy(true);
    try {
      const b = await api('/templates/' + template.id + '/pdf-preview', {
        method: 'POST',
        body: { parameters },
      });
      if (!active.current) return;
      notify.clearError();
      setPdfUrl(URL.createObjectURL(b));
      setPreviewMode('pdf');
      setPreviewParams(JSON.stringify(parameters));
    } catch (e) {
      formError(e);
    } finally {
      setBusy(false);
    }
  }
  async function generate() {
    if (!checkForm()) return;
    setBusy(true);
    try {
      const b = await api('/templates/' + template.id + '/pdf', { method: 'POST', body: { parameters } });
      const url = URL.createObjectURL(b);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'report-' + new Date().toISOString().slice(0, 10) + '.pdf';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      notify('Звіт успішно сформовано');
    } catch (e) {
      formError(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <Link className="back-link" to="/">
        <ArrowLeft size={17} /> До каталогу
      </Link>
      <div className="page-intro">
        <div>
          <div className="eyebrow">ГЕНЕРАЦІЯ ДОКУМЕНТА</div>
          <h1>{template.name}</h1>
          <p>Укажіть параметри, перегляньте результат і завантажте PDF-файл.</p>
        </div>
      </div>
      <div className="form-layout">
        <div className="panel">
          <div className="panel-header">
            <SlidersHorizontal size={20} />
            <div>
              <h2>Параметри генерації</h2>
              <p>Дані для фільтрації та заповнення звіту</p>
            </div>
          </div>
          <ParameterForm fields={fields} values={parameters} errors={fieldErrors} onChange={changeParam} />
          <div className="button-row">
            <Button icon={Download} loading={busy} onClick={generate}>
              Згенерувати PDF
            </Button>
            <Button icon={FileText} secondary loading={busy} onClick={runPreview}>
              Попередній перегляд
            </Button>
            <Button icon={Grid2X2} secondary loading={busy} onClick={pdfPreview}>
              Сторінки PDF
            </Button>
          </div>
          <div className="divider-line" />
          {template.is_published ? (
            <button type="button" className="subscription-link" onClick={() => setSubForm(true)}>
              <CalendarClock size={18} /> Налаштувати автоматичну розсилку цього звіту
            </button>
          ) : (
            <p className="hint">Автоматична розсилка доступна лише для опублікованих шаблонів.</p>
          )}
        </div>
        <div className="panel preview-panel">
          <div className="panel-header">
            <FileText size={19} />
            <div>
              <h2>Попередній перегляд</h2>
              <p>Зовнішній вигляд документа A4</p>
            </div>
          </div>
          {(preview || pdfUrl) && previewParams !== JSON.stringify(parameters) && (
            <p className="hint preview-stale">Параметри змінено — оновіть перегляд.</p>
          )}
          {previewMode === 'pdf' && pdfUrl ? (
            <>
              <iframe title="Сторінки PDF" src={pdfUrl} className="pdf-preview" />
              <p className="hint">
                Точний вигляд сторінок готового PDF.{' '}
                <a href={pdfUrl} target="_blank" rel="noopener noreferrer">
                  Відкрити в новій вкладці
                </a>
              </p>
            </>
          ) : preview ? (
            <>
              <SheetPreview html={preview} />
              <p className="hint">Ширина й переноси як у PDF. Межі сторінок показує кнопка «Сторінки PDF».</p>
            </>
          ) : (
            <div className="preview-blank">
              <div className="paper-placeholder">
                <span />
                <span />
                <span />
                <span />
                <div />
              </div>
              <p>Натисніть «Попередній перегляд», щоб побачити документ</p>
            </div>
          )}
        </div>
      </div>
      {subForm && (
        <SubscriptionForm
          templates={templates}
          initial={{ templateId: template.id, parameters }}
          notify={notify}
          onClose={() => setSubForm(false)}
          onSaved={sub => {
            setSubForm(false);
            notify(
              `Розсилку створено. Перший лист: ${kyivDateTime(sub.next_run_at)}. Керування — у розділі «Розсилка»`,
            );
          }}
        />
      )}
    </>
  );
}
