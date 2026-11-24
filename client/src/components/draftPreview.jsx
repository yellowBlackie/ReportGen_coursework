import { RefreshCcw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { Button, Modal, SheetPreview } from './common.jsx';

// Застосовується лише відповідь на останній запит, тож пізня відповідь не перезапише новіший результат.
// На 429 — автоматичний повтор після паузи.
export function useDraftPreview(payload, active, { delay = 600 } = {}) {
  const key = payload ? JSON.stringify(payload) : '';
  const [state, setState] = useState({ html: '', meta: null, error: '', loading: false, shownKey: '' });
  const [nonce, setNonce] = useState(0);
  const seq = useRef(0),
    ctrl = useRef(null),
    shown = useRef(''),
    retry = useRef(null);
  useEffect(
    () => () => {
      ctrl.current?.abort();
      clearTimeout(retry.current);
    },
    [],
  );
  useEffect(() => {
    if (!active || !key) return;
    // Цю версію вже показано (наприклад, зміну скасовано), тому старе повідомлення неактуальне.
    if (shown.current === key) {
      seq.current++;
      setState(s => (s.error || s.loading ? { ...s, error: '', loading: false } : s));
      return;
    }
    const id = ++seq.current;
    const timer = setTimeout(
      async () => {
        ctrl.current?.abort();
        const c = new AbortController();
        ctrl.current = c;
        setState(s => ({ ...s, loading: true }));
        try {
          const r = await api('/templates/draft-preview', {
            method: 'POST',
            body: JSON.parse(key),
            signal: c.signal,
          });
          if (id !== seq.current) return;
          shown.current = key;
          setState({ html: r.html, meta: r.meta, error: '', loading: false, shownKey: key });
        } catch (e) {
          if (e.name === 'AbortError' || id !== seq.current) return;
          if (e.status === 429) {
            const wait = Math.min(15, Number(e.retryAfter) || 5);
            setState(s => ({
              ...s,
              loading: false,
              error: `Забагато оновлень поспіль — перегляд оновиться автоматично за ${wait} с`,
            }));
            clearTimeout(retry.current);
            retry.current = setTimeout(() => setNonce(n => n + 1), wait * 1000);
            return;
          }
          setState(s => ({ ...s, loading: false, error: e.message, field: e.field }));
        }
      },
      state.html ? delay : 0,
    );
    return () => clearTimeout(timer);
  }, [key, active, nonce]);
  return {
    ...state,
    stale: Boolean(state.html) && state.shownKey !== key,
    pending: active && Boolean(key) && state.shownKey !== key,
  };
}

// PDF — лише за явною дією: на сервері суворіший ліміт і спільна черга генерації.
export function useDraftPdf() {
  const [pdf, setPdf] = useState({ url: '', key: '', loading: false });
  const seq = useRef(0);
  useEffect(
    () => () => {
      if (pdf.url) URL.revokeObjectURL(pdf.url);
    },
    [pdf.url],
  );
  async function make(payload, notify) {
    const id = ++seq.current,
      key = JSON.stringify(payload);
    setPdf(p => ({ ...p, loading: true }));
    try {
      const blob = await api('/templates/draft-pdf-preview', { method: 'POST', body: payload });
      if (id !== seq.current) return;
      notify.clearError?.();
      setPdf({ url: URL.createObjectURL(blob), key, loading: false });
    } catch (e) {
      if (id === seq.current) {
        setPdf(p => ({ ...p, loading: false }));
        notify(e.message, true);
      }
    }
  }
  return { ...pdf, make, clear: () => setPdf({ url: '', key: '', loading: false }) };
}

// У редакторі HTML delay більший: очищення великого HTML на сервері ресурсоємне.
export function DraftPreviewPane({ payload, active, notify, title = 'Попередній перегляд', delay = 600 }) {
  const preview = useDraftPreview(payload, active, { delay });
  const pdf = useDraftPdf();
  const [mode, setMode] = useState('html');
  const key = payload ? JSON.stringify(payload) : '';
  const status =
    preview.loading || preview.pending
      ? 'Оновлення…'
      : preview.error
        ? 'Помилка перегляду'
        : preview.html
          ? 'Актуально'
          : '';
  return (
    <section className="draft-preview" aria-label={title}>
      <div className="draft-preview-bar">
        <div className="segmented" role="group" aria-label="Режим перегляду">
          <button type="button" aria-pressed={mode === 'html'} onClick={() => setMode('html')}>
            Аркуш
          </button>
          <button
            type="button"
            aria-pressed={mode === 'pdf'}
            disabled={!payload || pdf.loading}
            onClick={async () => {
              setMode('pdf');
              if (pdf.key !== key) await pdf.make(payload, notify);
            }}
          >
            {pdf.loading ? 'Формування PDF…' : 'Сторінки PDF'}
          </button>
        </div>
        <span
          className={'draft-status' + (preview.error ? ' draft-status-error' : '')}
          role="status"
          aria-live="polite"
        >
          {mode === 'html'
            ? status
            : pdf.loading
              ? 'Формування PDF…'
              : pdf.key && pdf.key !== key
                ? 'PDF застарів — оновіть'
                : ''}
        </span>
      </div>
      {preview.error && mode === 'html' && (
        <p className="draft-error" role="alert">
          {preview.error}
          {preview.html ? ' Показано останню коректну версію.' : ''}
        </p>
      )}
      {mode === 'pdf' ? (
        pdf.url ? (
          <>
            <iframe title="Сторінки PDF чернетки" src={pdf.url} className="pdf-preview draft-pdf" />
            {pdf.key !== key && (
              <Button
                type="button"
                secondary
                icon={RefreshCcw}
                loading={pdf.loading}
                onClick={() => pdf.make(payload, notify)}
              >
                Оновити PDF
              </Button>
            )}
          </>
        ) : (
          <p className="hint">
            {pdf.loading
              ? 'Формування сторінок PDF…'
              : 'Натисніть «Сторінки PDF», щоб побачити точний вигляд сторінок.'}
          </p>
        )
      ) : preview.html ? (
        <div className={preview.stale ? 'draft-sheet draft-sheet-stale' : 'draft-sheet'}>
          <SheetPreview html={preview.html} />
        </div>
      ) : (
        <div className="preview-blank">
          <p>{preview.loading || preview.pending ? 'Формування перегляду…' : 'Перегляд з’явиться тут.'}</p>
        </div>
      )}
      {preview.meta?.truncated && mode === 'html' && (
        <p className="hint">
          Показано перші {preview.meta.shown_count} з {preview.meta.total_count} записів.
        </p>
      )}
      <p className="hint">
        Поля без значення показано маркером ‹назва› — лише в перегляді. Дані таблиць — з бази продажів.
      </p>
    </section>
  );
}

export function UnsavedConfirm({
  onStay,
  onLeave,
  text = 'Зміни шаблону не збережено. Якщо вийти зараз, їх буде втрачено.',
}) {
  return (
    <Modal title="Незбережені зміни" onClose={onStay}>
      <p>{text}</p>
      <div className="modal-actions">
        <Button type="button" secondary onClick={onStay}>
          Залишитися
        </Button>
        <Button type="button" danger onClick={onLeave}>
          Вийти без збереження
        </Button>
      </div>
    </Modal>
  );
}

// Реєструє в App перевірку незбережених змін: перехід на іншу адресу (меню, посилання, кнопки
// браузера) тоді потребує підтвердження. isDirty читається в момент переходу, тому завжди актуальна.
export function useLeaveGuard(setLeaveGuard, isDirty) {
  const check = useRef(isDirty);
  check.current = isDirty;
  useEffect(() => {
    setLeaveGuard?.(() => check.current());
    return () => setLeaveGuard?.(null);
  }, []);
}

export function useBeforeUnload(dirty) {
  useEffect(() => {
    if (!dirty) return;
    const h = e => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [dirty]);
}
