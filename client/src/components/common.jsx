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

export const TOAST_MS = 15000;

// Кожне нове повідомлення має свій id, тож старий таймер не закриє нове.
export function Notifier({ message, onClose }) {
  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => onClose(message.id), TOAST_MS);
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

// Аркуш лишається завширшки A4 і лише масштабується, щоб переноси рядків збігалися з PDF.
// allow-scripts потрібен для серверного скрипту таблиць; без allow-same-origin він ізольований від застосунку.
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

// className замість селектора :has(), якого немає в Chrome < 105 і Firefox < 121.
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
