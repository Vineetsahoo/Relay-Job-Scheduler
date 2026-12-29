import { lazy, ReactElement, ReactNode, Suspense } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { AuthProvider, useAuth } from './AuthContext';
import { signInPath } from './lib/next';
import { HandoffProvider } from './site/Handoff';

const HomePage = lazy(() => import('./site/pages/Home').then((m) => ({ default: m.HomePage })));
const inner = (name: 'HowItWorksPage' | 'FeaturesPage' | 'ProofPage' | 'QuickstartPage' | 'DocsPage' | 'NotFoundPage') =>
  lazy(() => import('./site/pages/Inner').then((m) => ({ default: m[name] })));
const HowItWorksPage = inner('HowItWorksPage');
const FeaturesPage = inner('FeaturesPage');
const ProofPage = inner('ProofPage');
const QuickstartPage = inner('QuickstartPage');
const DocsPage = inner('DocsPage');
const NotFoundPage = inner('NotFoundPage');
const AuthPage = lazy(() => import('./auth/AuthPage').then((m) => ({ default: m.AuthPage })));
const Dashboard = lazy(() => import('./app/Dashboard').then((m) => ({ default: m.Dashboard })));
const SampleDashboard = lazy(() => import('./app/Dashboard').then((m) => ({ default: m.SampleDashboard })));

function RequireAuth({ children }: { children: ReactElement }) {
  const { user, checking } = useAuth();
  const { pathname, search } = useLocation();
  if (checking) return <Blank />;
  return user ? children : <Navigate to={signInPath(pathname + search)} replace />;
}

const Blank = () => <div style={{ minHeight: '100vh' }} aria-busy="true" />;
const Page = ({ children }: { children: ReactNode }) => <Suspense fallback={<Blank />}>{children}</Suspense>;

/** Dashboard addresses from before the website moved in at "/". */
function Moved() {
  const { pathname, search } = useLocation();
  return <Navigate to={`/app${pathname}${search}`} replace />;
}

export default function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <HandoffProvider>
          <Page>
            <Routes>
              <Route path="/" element={<HomePage />} />
              <Route path="/how-it-works" element={<HowItWorksPage />} />
              <Route path="/features" element={<FeaturesPage />} />
              <Route path="/proof" element={<ProofPage />} />
              <Route path="/quickstart" element={<QuickstartPage />} />
              <Route path="/docs" element={<DocsPage />} />
              <Route path="/sign-in" element={<AuthPage mode="sign-in" />} />
              <Route path="/sign-up" element={<AuthPage mode="sign-up" />} />
              <Route path="/login" element={<Navigate to="/sign-in" replace />} />
              <Route path="/app/*" element={<RequireAuth><Dashboard /></RequireAuth>} />
              <Route path="/demo/*" element={<SampleDashboard />} />
              {['queues', 'jobs', 'workers', 'dead-letter', 'charts', 'settings'].map((p) => (
                <Route key={p} path={`/${p}/*`} element={<Moved />} />
              ))}
              <Route path="*" element={<NotFoundPage />} />
            </Routes>
          </Page>
        </HandoffProvider>
      </AuthProvider>
    </BrowserRouter>
  );
}
