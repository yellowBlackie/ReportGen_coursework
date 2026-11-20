import { ArrowRight, Check, ShieldCheck } from 'lucide-react';
import { useState } from 'react';
import { api } from '../api.js';
import { PASSWORD_MAX_BYTES, PASSWORD_MIN_LENGTH, newPasswordProblem, utf8Length } from '../passwordRules.js';
import { Brand, Button } from './common.jsx';
import { CheckEmail, VerifyEmail } from './EmailVerification.jsx';

export function Auth({ onAuth, notify, verifyToken, onVerified }) {
  const [register, setRegister] = useState(false),
    [email, setEmail] = useState(''),
    [password, setPassword] = useState(''),
    [busy, setBusy] = useState(false),
    [pending, setPending] = useState(null);
  // Те саме правило, що й на сервері (див. passwordRules.js).
  const tooLong = register && utf8Length(password) > PASSWORD_MAX_BYTES;
  async function submit(e) {
    e.preventDefault();
    const problem = register && newPasswordProblem(password);
    if (problem) {
      notify(problem, true);
      return;
    }
    setBusy(true);
    try {
      const r = await api('/auth/' + (register ? 'register' : 'login'), {
        method: 'POST',
        body: { email, password },
      });
      // Обліковий запис створено, але увійти можна лише після підтвердження email.
      if (r.verification)
        setPending({ email: r.verification.email, reason: r.verification.sent ? 'sent' : 'failed' });
      else onAuth(r.user);
    } catch (e) {
      if (e.code === 'email_not_verified') setPending({ email: email.trim().toLowerCase(), reason: 'login' });
      else notify(e.message, true);
    } finally {
      setBusy(false);
    }
  }
  function backToLogin() {
    setPending(null);
    setRegister(false);
    setPassword('');
    onVerified();
  }
  let content;
  if (verifyToken) content = <VerifyEmail token={verifyToken} notify={notify} onDone={backToLogin} />;
  else if (pending) content = <CheckEmail {...pending} notify={notify} onBack={backToLogin} />;
  return (
    <div className="auth-shell">
      <div className="auth-left">
        <div className="auth-brand">
          <Brand />
        </div>
        <div className="auth-pitch">
          <div className="eyebrow light">ЄДИНИЙ ПРОСТІР ДЛЯ ДОКУМЕНТІВ</div>
          <h1>
            Звіти, які
            <br />
            створюються <em>самі.</em>
          </h1>
          <p>Шаблони, параметри, готовий PDF. Автоматизуйте звітність і зосередьтесь на важливішому.</p>
          <div className="auth-facts">
            <span>
              <Check size={16} /> Зручний конструктор
            </span>
            <span>
              <Check size={16} /> Швидка генерація
            </span>
            <span>
              <Check size={16} /> Розсилка за графіком
            </span>
          </div>
        </div>
        <div className="auth-foot">© 2026 ReportGen · Навчальний проєкт</div>
      </div>
      <div className="auth-right">
        <div className="auth-form-wrap">
          <div className="auth-mobile-brand">
            <Brand />
          </div>
          {content || (
            <>
              <div className="eyebrow">ЛАСКАВО ПРОСИМО</div>
              <h2>{register ? 'Створити обліковий запис' : 'Увійти до системи'}</h2>
              <p className="text-muted">
                {register
                  ? 'Зареєструйтеся, щоб працювати зі своїми звітами.'
                  : 'Увійдіть, щоб продовжити роботу зі звітами.'}
              </p>
              <form onSubmit={submit} className="auth-form">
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
                <label>
                  Пароль
                  <input
                    type="password"
                    value={password}
                    onChange={e => setPassword(e.target.value)}
                    placeholder={register ? `Не менше ${PASSWORD_MIN_LENGTH} символів` : undefined}
                    autoComplete={register ? 'new-password' : 'current-password'}
                    required
                    minLength={register ? PASSWORD_MIN_LENGTH : 1}
                    aria-invalid={tooLong ? 'true' : undefined}
                    aria-describedby={tooLong ? 'password-error' : undefined}
                  />
                  {tooLong && (
                    <small id="password-error" className="field-error" role="alert">
                      {newPasswordProblem(password)}
                    </small>
                  )}
                </label>
                <Button loading={busy}>
                  {register ? 'Зареєструватися' : 'Увійти'}
                  <ArrowRight size={16} />
                </Button>
              </form>
              <p className="auth-switch">
                {register ? 'Вже є обліковий запис?' : 'Ще немає облікового запису?'}{' '}
                <button onClick={() => setRegister(!register)}>{register ? 'Увійти' : 'Створити'}</button>
              </p>
              <div className="auth-note">
                <ShieldCheck size={18} /> Безпечна авторизація з використанням JWT
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
