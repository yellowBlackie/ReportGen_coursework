import { FileText, LayoutTemplate, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

export const iconFor = source =>
  source === 'builder' ? <LayoutTemplate size={23} /> : <FileText size={23} />;

export function Brand() {
  return (
    <div className="brand-mark">
      <span className="brand-symbol">
        <FileText size={18} strokeWidth={2.5} />
      </span>
      <span>
        Report<span className="brand-accent">Gen</span>
      </span>
    </div>
  );
}

export function Button({
  children,
  icon: Icon,
  loading = false,
  secondary = false,
  danger = false,
  ...props
}) {
  return (
    <button
      className={'btn ' + (secondary ? 'btn-outline ' : '') + (danger ? 'btn-danger' : '')}
      disabled={loading || props.disabled}
      {...props}
    >
      {Icon && <Icon size={16} />} {loading ? 'Зачекайте…' : children}
    </button>
  );
}

// Спливні повідомлення: червоні (помилки) закриваються автоматично через 15 с, повідомлення про успіх — кнопкою ×
// або наступним повідомленням.
// Таймер прив'язаний до id повідомлення: нове повідомлення отримує власний відлік, а таймер попереднього скасовується;
// onClose(id) закриває лише те повідомлення, для якого його викликано.
export const ERROR_TOAST_MS = 15000;

export function Notifier({ message, onClose }) {
  useEffect(() => {
    if (!message?.error) return;
    const timer = setTimeout(() => onClose(message.id), ERROR_TOAST_MS);
    return () => clearTimeout(timer);
  }, [message?.id]);
  if (!message) return null;
  return (
    <div
      key={message.id}
      className={'toast ' + (message.error ? 'toast-error' : '')}
      role={message.error ? 'alert' : 'status'}
    >
      <span>{message.text}</span>
      <button onClick={() => onClose(message.id)} aria-label="Закрити">
        <X size={15} />
      </button>
    </div>
  );
}

// Попередній перегляд: аркуш завширшки A4 (як у PDF) масштабується під ширину панелі, тому переноси рядків
// і таблиці збігаються з готовим PDF. iframe ізольований (sandbox без allow-same-origin); у документі дозволено
// лише серверний скрипт вирівнювання таблиць (CSP за хешем).
export const A4_WIDTH_PX = (210 / 25.4) * 96,
  PREVIEW_HEIGHT = 500;

export function SheetPreview({ html }) {
  const box = useRef(null),
    [scale, setScale] = useState(0.7);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const update = () => setScale(Math.min(1, el.clientWidth / A4_WIDTH_PX) || 0.7);
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <div className="sheet-preview" ref={box}>
      <iframe
        title="Попередній перегляд звіту"
        sandbox="allow-scripts"
        srcDoc={html}
        style={{
          width: A4_WIDTH_PX + 'px',
          height: PREVIEW_HEIGHT / scale + 'px',
          transform: `scale(${scale})`,
        }}
      />
    </div>
  );
}

// Діалогове вікно застосунку (замість системних confirm/alert): Esc закриває, фокус переходить у вікно.
// className — додатковий клас вікна для окремих форм (замість селектора :has(), якого немає в Chrome < 105 і Firefox < 121).
export function Modal({ title, onClose, children, wide = false, className = '' }) {
  const box = useRef(null);
  useEffect(() => {
    const prev = document.activeElement;
    box.current?.focus();
    const onKey = e => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      prev?.focus?.();
    };
  }, []);
  return (
    <div
      className="modal-backdrop"
      onMouseDown={e => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={'modal' + (wide ? ' modal-wide' : '') + (className ? ' ' + className : '')}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        ref={box}
      >
        <div className="modal-header">
          <h2>{title}</h2>
          <button className="modal-close" aria-label="Закрити" onClick={onClose}>
            <X size={18} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}
