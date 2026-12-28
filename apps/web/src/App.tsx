import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { AuthProvider } from './auth/AuthContext.js';
import { ProtectedRoute } from './auth/ProtectedRoute.js';
import { AppShell } from './components/AppShell.js';
import { ErrorBoundary } from './components/ErrorBoundary.js';
import { IncidentsPage } from './pages/IncidentsPage.js';
import { LoginPage } from './pages/LoginPage.js';
import { OverviewPage } from './pages/OverviewPage.js';
import { TelemetryPage } from './pages/TelemetryPage.js';
import { TrafficChaosPage } from './pages/TrafficChaosPage.js';
import { VaultConfigPage } from './pages/VaultConfigPage.js';

export function App() {
  return (
    <ErrorBoundary>
      <BrowserRouter>
        <AuthProvider>
          <Routes>
            <Route path="/login" element={<LoginPage />} />
            <Route element={<ProtectedRoute />}>
              <Route element={<AppShell />}>
                <Route path="/" element={<OverviewPage />} />
                <Route path="/traffic" element={<TrafficChaosPage />} />
                <Route path="/telemetry" element={<TelemetryPage />} />
                <Route path="/vault" element={<VaultConfigPage />} />
                <Route path="/incidents" element={<IncidentsPage />} />
              </Route>
            </Route>
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </AuthProvider>
      </BrowserRouter>
    </ErrorBoundary>
  );
}
