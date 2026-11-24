import { createRoot } from 'react-dom/client';
import { RouterProvider, createBrowserRouter } from 'react-router';
import { App } from './App.jsx';
import './style.css';

// Маршрути сторінок описано в App. Data router (createBrowserRouter) потрібен для useBlocker —
// підтвердження виходу з незбереженими змінами, зокрема кнопками браузера «Назад»/«Вперед».
const router = createBrowserRouter([{ path: '*', element: <App /> }]);

createRoot(document.getElementById('root')).render(<RouterProvider router={router} />);
