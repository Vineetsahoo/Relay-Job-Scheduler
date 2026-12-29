import { useEffect, useMemo, useState } from 'react';
import { Route, Routes } from 'react-router-dom';
import { setTransport } from '../api/client';
import { AuthContext, useAuth } from '../AuthContext';
import { ChartsPage } from '../pages/Charts';
import { DeadLetterPage } from '../pages/DeadLetter';
import { JobDetailPage } from '../pages/JobDetail';
import { OverviewPage } from '../pages/Overview';
import { QueueDetailPage } from '../pages/QueueDetail';
import { QueuesPage } from '../pages/Queues';
import { SettingsPage } from '../pages/Settings';
import { WorkersPage } from '../pages/Workers';
import { ProjectProvider } from '../ProjectContext';
import { useGo } from '../site/Handoff';
import { BaseContext } from './base';
import { Empty, Layout } from './Layout';
import './app.css';

function Screens() {
  return (
    <ProjectProvider>
      <Layout>
        <Routes>
          <Route index element={<OverviewPage />} />
          <Route path="queues" element={<QueuesPage />} />
          <Route path="queues/:id" element={<QueueDetailPage />} />
          <Route path="jobs/:id" element={<JobDetailPage />} />
          <Route path="workers" element={<WorkersPage />} />
          <Route path="dead-letter" element={<DeadLetterPage />} />
          <Route path="charts" element={<ChartsPage />} />
          <Route path="settings" element={<SettingsPage />} />
          <Route path="*" element={<Empty title="Nothing at this address" text="Pick a page from the menu." />} />
        </Routes>
      </Layout>
    </ProjectProvider>
  );
}

export function Dashboard() {
  return <BaseContext.Provider value="/app"><Screens /></BaseContext.Provider>;
}

/** The same screens over an in-memory API. Nothing leaves the browser, and a reload starts afresh. */
export function SampleDashboard() {
  const real = useAuth();
  const go = useGo();
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let live = true;
    import('../sample/sampleApi').then((m) => {
      if (!live) return;
      setTransport(m.createSampleApi());
      setReady(true);
    });
    return () => {
      live = false;
      setTransport(null);
    };
  }, []);

  const auth = useMemo(
    () => ({
      ...real,
      sample: true,
      checking: false,
      user: { id: 'sample-user', name: 'Sample Admin', email: 'admin@example.com' },
      logout: async () => go('/', 'Relay'),
    }),
    [real, go]
  );

  if (!ready) return <div style={{ minHeight: '100vh' }} aria-busy="true" />;
  return (
    <AuthContext.Provider value={auth}>
      <BaseContext.Provider value="/demo"><Screens /></BaseContext.Provider>
    </AuthContext.Provider>
  );
}
