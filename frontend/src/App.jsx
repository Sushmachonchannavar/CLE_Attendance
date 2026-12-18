import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import Login from './pages/Login';
import Dashboard from './pages/Dashboard';
import Leaves from './pages/Leaves';
import OD from './pages/OD';
import Reports from './pages/Reports';
import Register from './pages/Register';
import LeaveRequests from './pages/LeaveRequests';
import ODRequests from './pages/ODRequests';
import Profile from './pages/Profile';
import Attendance from './pages/Attendance';
import LocationTracking from './pages/LocationTracking';
import SecurityAudit from './pages/SecurityAudit';
import SelectInstitute from './pages/SelectInstitute';
import LocationTracker from './components/LocationTracker';
import DownloadApp from './pages/DownloadApp';
import LoadingScreen from './components/LoadingScreen';
import { AuthProvider, useAuth } from './context/AuthContext';
import { ToastProvider } from './context/ToastContext';

const isPrincipalUser = (user) => {
  const r = user?.role?.toLowerCase();
  return r === 'hoi' || r === 'principal';
};

/**
 * Route guard that requires active authentication.
 * Principals must complete post-OTP institute selection before entering dashboard modules.
 */
const PrivateRoute = ({ children }) => {
  const { user, loading } = useAuth();
  if (loading) return <LoadingScreen message="Restoring secure session..." />;
  if (!user) return <Navigate to="/login" replace />;
  if (isPrincipalUser(user) && !user.instituteId) {
    return <Navigate to="/select-institute" replace />;
  }
  return children;
};

/**
 * Route guard for the Principal "Select Your Institute" step.
 */
const InstituteSelectionRoute = ({ children }) => {
  const { user, loading } = useAuth();
  if (loading) return <LoadingScreen message="Verifying session..." />;
  if (!user) return <Navigate to="/login" replace />;
  return isPrincipalUser(user) ? children : <Navigate to="/dashboard" replace />;
};

/**
 * Route guard specifically for guest-only pages (e.g. /login, /register).
 * Protects against browser Back navigation into login while a valid session exists.
 * Redirects authenticated users directly to their appropriate view with replace.
 */
const PublicOnlyRoute = ({ children }) => {
  const { user, loading } = useAuth();
  if (loading) return <LoadingScreen message="Verifying session..." />;
  if (!user) return children;
  if (isPrincipalUser(user) && !user.instituteId) {
    return <Navigate to="/select-institute" replace />;
  }
  return <Navigate to="/dashboard" replace />;
};

/**
 * Route guard for Live GPS Tracking (Admin accesses all institutes; Principal accesses selected institute).
 */
const ManagementRoute = ({ children }) => {
  const { user, loading } = useAuth();
  if (loading) return <LoadingScreen message="Verifying access..." />;
  if (!user) return <Navigate to="/login" replace />;
  const r = user.role?.toLowerCase();
  if (r === 'admin') return children;
  if (r === 'hoi' || r === 'principal') {
    return user.instituteId ? children : <Navigate to="/select-institute" replace />;
  }
  return <Navigate to="/dashboard" replace />;
};

/**
 * Route guard strictly limited to Society Administrators (Principals & Staff denied).
 */
const AdminOnlyRoute = ({ children }) => {
  const { user, loading } = useAuth();
  if (loading) return <LoadingScreen message="Verifying administrator access..." />;
  if (!user) return <Navigate to="/login" replace />;
  return user.role?.toLowerCase() === 'admin' ? children : <Navigate to="/dashboard" replace />;
};

function App() {
  return (
    <AuthProvider>
      <ToastProvider>
        <LocationTracker />
        <BrowserRouter>
        <Routes>
          <Route path="/download" element={<DownloadApp />} />
          <Route path="/install" element={<DownloadApp />} />
          <Route path="/login" element={<PublicOnlyRoute><Login /></PublicOnlyRoute>} />
          <Route path="/register" element={<PublicOnlyRoute><Register /></PublicOnlyRoute>} />
          <Route
            path="/select-institute"
            element={
              <InstituteSelectionRoute>
                <SelectInstitute />
              </InstituteSelectionRoute>
            }
          />
          <Route
            path="/dashboard"
            element={
              <PrivateRoute>
                <Dashboard />
              </PrivateRoute>
            }
          />
          <Route
            path="/attendance"
            element={
              <PrivateRoute>
                <Attendance />
              </PrivateRoute>
            }
          />
          <Route
            path="/profile"
            element={
              <PrivateRoute>
                <Profile />
              </PrivateRoute>
            }
          />
          <Route
            path="/leaves"
            element={
              <PrivateRoute>
                <Leaves />
              </PrivateRoute>
            }
          />
          <Route
            path="/od"
            element={
              <PrivateRoute>
                <OD />
              </PrivateRoute>
            }
          />
          <Route
            path="/leave-requests"
            element={
              <PrivateRoute>
                <LeaveRequests />
              </PrivateRoute>
            }
          />
          <Route
            path="/staff-leave-requests"
            element={
              <PrivateRoute>
                <LeaveRequests />
              </PrivateRoute>
            }
          />
          <Route
            path="/od-requests"
            element={
              <PrivateRoute>
                <ODRequests />
              </PrivateRoute>
            }
          />
          <Route
            path="/staff-od-requests"
            element={
              <PrivateRoute>
                <ODRequests />
              </PrivateRoute>
            }
          />
          <Route
            path="/reports"
            element={
              <PrivateRoute>
                <Reports />
              </PrivateRoute>
            }
          />
          <Route
            path="/admin/tracking"
            element={
              <ManagementRoute>
                <LocationTracking />
              </ManagementRoute>
            }
          />
          <Route
            path="/admin/security"
            element={
              <AdminOnlyRoute>
                <SecurityAudit />
              </AdminOnlyRoute>
            }
          />
          <Route path="*" element={<Navigate to="/dashboard" replace />} />
        </Routes>
      </BrowserRouter>
      </ToastProvider>
    </AuthProvider>
  );
}

export default App;
