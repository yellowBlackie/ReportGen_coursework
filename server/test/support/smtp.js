// Мінімальний SMTP-сервер на 127.0.0.1 для тестів: приймає листи замість Resend.
// fail = true — відхиляє лист кодом 550 (збій SMTP).
import net from 'node:net';

// Тіло листа може бути в quoted-printable або base64 — декодуємо обидва варіанти.
function decode(raw) {
  const qp = raw
    .replace(/=\r\n/g, '')
    .replace(/=([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  const parts = raw
    .split('\r\n\r\n')
    .filter(p => /^[A-Za-z0-9+/=\r\n]{40,}$/.test(p.trim()))
    .map(p => Buffer.from(p, 'base64').toString('utf8'));
  return [Buffer.from(qp, 'latin1').toString('utf8'), ...parts].join('\n');
}

export async function startSmtp() {
  const smtp = { mails: [], fail: false };
  const server = net.createServer(socket => {
    socket.setEncoding('latin1');
    let buf = '',
      data = null,
      to = [];
    const reply = line => socket.write(line + '\r\n');
    reply('220 test SMTP');
    socket.on('data', chunk => {
      buf += chunk;
      for (;;) {
        if (data !== null) {
          const end = buf.indexOf('\r\n.\r\n');
          if (end < 0) return;
          smtp.mails.push({ to, body: decode(data + buf.slice(0, end)) });
          buf = buf.slice(end + 5);
          data = null;
          to = [];
          reply('250 OK');
          continue;
        }
        const end = buf.indexOf('\r\n');
        if (end < 0) return;
        const line = buf.slice(0, end),
          cmd = line.slice(0, 4).toUpperCase();
        buf = buf.slice(end + 2);
        if (cmd === 'MAIL' && smtp.fail) reply('550 Mailbox unavailable');
        else if (cmd === 'RCPT') {
          to.push(/<(.+)>/.exec(line)?.[1]);
          reply('250 OK');
        } else if (cmd === 'DATA') {
          data = '';
          reply('354 End with <CRLF>.<CRLF>');
        } else if (cmd === 'QUIT') {
          reply('221 Bye');
          socket.end();
        } else reply('250 OK');
      }
    });
    socket.on('error', () => {});
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  smtp.port = server.address().port;
  smtp.close = () => new Promise(resolve => server.close(resolve));
  // Чекає, поки надійде count-й лист.
  smtp.waitFor = async (count, timeoutMs = 5000) => {
    const until = Date.now() + timeoutMs;
    while (smtp.mails.length < count) {
      if (Date.now() > until) throw new Error(`лист №${count} не надійшов`);
      await new Promise(r => setTimeout(r, 20));
    }
    return smtp.mails[count - 1];
  };
  return smtp;
}
