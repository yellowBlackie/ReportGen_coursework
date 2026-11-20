// Помилки, повідомлення яких безпечно показувати клієнту (без внутрішніх деталей сервера).
export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}
// field — назва поля форми, до якого належить помилка (клієнт підсвічує це поле).
export class ValidationError extends HttpError {
  constructor(message, field) {
    super(400, message);
    this.name = 'ValidationError';
    if (field) this.field = field;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = value => typeof value === 'string' && UUID_RE.test(value);
