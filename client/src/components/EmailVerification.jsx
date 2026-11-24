import { ArrowLeft, ArrowRight, CircleAlert, CircleCheck, MailCheck, RotateCw } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { Button } from './common.jsx';

const RESEND_WAIT_SEC = 60;
const clock = s => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

// Токен приходить у фрагменті посилання (фрагмент не надсилається на сервер); прибираємо його з адреси,
// щоб не лишався в історії. history.state зберігається: у ньому React Router тримає позицію запису.
export function takeVerifyToken() {
  const m = /^#verify=([\w-]+)$/.exec(window.location.hash);
  if (m)
    window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
  return m?.[1] || '';
}

// Без email (сторінка простроченого посилання) показує поле для адреси.
function Resend({ email: knownEmail, wait: initialWait = 0, notify }) {
  const [email, setEmail] = useState(knownEmail || ''),
    [wait, setWait] = useState(initialWait),
    [busy, setBusy] = useState(false),
    [done, setDone] = useState(false);
  useEffect(() => {
    if (wait <= 0) return;
    const timer = setTimeout(() => setWait(w => w - 1), 1000);
    return () => clearTimeout(timer);
  }, [wait]);
  async function resend(e) {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await api('/auth/resend-verification', { method: 'POST', body: { email } });
      setDone(true);
      setWait(r.retry_after || RESEND_WAIT_SEC);
    } catch (err) {
      notify(err.message, true);
      if (err.retryAfter) setWait(Number(err.retryAfter) || RESEND_WAIT_SEC);
    } finally {
      setBusy(false);
    }
  }
  return (
    <form onSubmit={resend} className="auth-form verify-resend">
      {!knownEmail && (
        <label>
          Електронна пошта
          <input
            type="email"
            value={email}
            onChange={e => setEmail(e.target.value)}
            placeholder="name@company.ua"
            autoComplete="email"
            required
          />
        </label>
      )}
      <Button loading={busy} secondary disabled={wait > 0}>
        <RotateCw size={16} />
        {wait > 0 ? `Надіслати повторно через ${clock(wait)}` : 'Надіслати лист повторно'}
      </Button>
      <p className="verify-hint" role="status">
        {done && 'Якщо адреса зареєстрована й ще не підтверджена, новий лист уже надіслано.'}
      </p>
    </form>
  );
}

const CHECK_TEXT = {
  sent: email => (
    <>
      Ми надіслали лист на <strong>{email}</strong>. Перейдіть за посиланням у ньому протягом 30 хвилин, щоб
      підтвердити реєстрацію.
    </>
  ),
  login: email => (
    <>
      Обліковий запис <strong>{email}</strong> ще не підтверджено. Знайдіть лист від ReportGen або надішліть
      новий.
    </>
  ),
};

// reason: sent — лист надіслано, failed — збій SMTP, login — спроба входу без підтвердження.
export function CheckEmail({ email, reason, notify, onBack }) {
  return (
    <div className="verify-state">
      <span className={'verify-icon ' + (reason === 'failed' ? 'verify-icon-error' : '')}>
        {reason === 'failed' ? <CircleAlert size={26} /> : <MailCheck size={26} />}
      </span>
      <h2>Перевірте пошту</h2>
      {reason === 'failed' ? (
        <p className="field-error" role="alert">
          Обліковий запис створено, але лист на {email} не вдалося надіслати. Спробуйте надіслати його
          повторно.
        </p>
      ) : (
        <p className="text-muted">{CHECK_TEXT[reason](email)}</p>
      )}
      <Resend email={email} wait={reason === 'sent' ? RESEND_WAIT_SEC : 0} notify={notify} />
      <button type="button" className="plain-link verify-back" onClick={onBack}>
        <ArrowLeft size={15} /> Повернутися до входу
      </button>
    </div>
  );
}

// Пароль потрібен, щоб лист після чужої реєстрації не підтвердив обліковий запис із чужим паролем.
export function VerifyEmail({ token, notify, onDone }) {
  const [state, setState] = useState('form'),
    [password, setPassword] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  async function confirm(e) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api('/auth/verify-email', { method: 'POST', body: { token, password } });
      setState('ok');
    } catch (err) {
      if (err.code === 'expired') setState('expired');
      else if (err.code === 'invalid' || err.status === 404) setState('invalid');
      else setError(err.message);
    } finally {
      setBusy(false);
    }
  }
  const back = (
    <button type="button" className="plain-link verify-back" onClick={onDone}>
      <ArrowLeft size={15} /> Повернутися до входу
    </button>
  );
  if (state === 'form')
    return (
      <div className="verify-state">
        <span className="verify-icon">
          <MailCheck size={26} />
        </span>
        <h2>Підтвердження email</h2>
        <p className="text-muted">
          Введіть пароль, який ви вказали під час реєстрації, — так ми переконаємося, що обліковий запис
          створили саме ви.
        </p>
        <form onSubmit={confirm} className="auth-form">
          <label>
            Пароль
            <input
              type="password"
              value={password}
              onChange={e => setPassword(e.target.value)}
              autoComplete="current-password"
              required
              autoFocus
              aria-invalid={error ? 'true' : undefined}
              aria-describedby={error ? 'verify-error' : undefined}
            />
            {error && (
              <small id="verify-error" className="field-error" role="alert">
                {error}
              </small>
            )}
          </label>
          <Button loading={busy}>
            Підтвердити email <ArrowRight size={16} />
          </Button>
        </form>
        {back}
      </div>
    );
  if (state === 'ok')
    return (
      <div className="verify-state" role="status">
        <span className="verify-icon verify-icon-ok">
          <CircleCheck size={26} />
        </span>
        <h2>Email підтверджено</h2>
        <p className="text-muted">Дякуємо! Тепер ви можете увійти до ReportGen зі своїм паролем.</p>
        <Button onClick={onDone} autoFocus>
          Перейти до входу <ArrowRight size={16} />
        </Button>
      </div>
    );
  return (
    <div className="verify-state">
      <span className="verify-icon verify-icon-error">
        <CircleAlert size={26} />
      </span>
      <h2>{state === 'expired' ? 'Посилання прострочене' : 'Посилання недійсне'}</h2>
      <p className="field-error" role="alert">
        {state === 'expired'
          ? 'Термін дії посилання минув.'
          : 'Посилання недійсне або вже використане. Можливо, ви вже підтвердили email — спробуйте увійти.'}
      </p>
      <p className="text-muted">Вкажіть адресу, з якою реєструвалися, і ми надішлемо нове посилання.</p>
      <Resend notify={notify} />
      {back}
    </div>
  );
}
