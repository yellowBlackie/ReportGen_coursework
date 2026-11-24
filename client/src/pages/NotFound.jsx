import { ArrowLeft, FileQuestion } from 'lucide-react';
import { Link } from 'react-router';

// Невідома адреса, а також шаблон, якого немає або до якого користувач не має доступу.
export function NotFound({
  title = 'Сторінку не знайдено',
  text = 'Адреса неправильна або сторінку було видалено.',
}) {
  return (
    <div className="empty-state" role="status">
      <FileQuestion size={34} />
      <h3>{title}</h3>
      <p>{text}</p>
      <Link className="btn btn-outline" to="/">
        <ArrowLeft size={16} /> До каталогу
      </Link>
    </div>
  );
}
