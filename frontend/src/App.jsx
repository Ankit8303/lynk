import { Routes, Route } from 'react-router-dom';
import Navbar from './components/Navbar';
import Home from './pages/Home';
import Shorten from './pages/Shorten';
import Dashboard from './pages/Dashboard';
import Analytics from './pages/Analytics';
import AdminDlq from './pages/AdminDlq';

export default function App() {
  return (
    <div className="min-h-screen">
      <Navbar />
      <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/app" element={<Shorten />} />
        <Route path="/dashboard" element={<Dashboard />} />
        <Route path="/analytics/:code" element={<Analytics />} />
        <Route path="/admin/dlq" element={<AdminDlq />} />
        <Route
          path="*"
          element={
            <div className="flex flex-col items-center justify-center min-h-[calc(100vh-4rem)] gap-3 px-6">
              <p className="font-display text-5xl font-bold tracking-tight text-ink">404</p>
              <p className="text-ink-muted text-[14px]">Page not found</p>
            </div>
          }
        />
      </Routes>
    </div>
  );
}
