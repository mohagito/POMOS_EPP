import fs from 'fs';
import path from 'path';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getAuth, Auth } from 'firebase-admin/auth';

let cachedAdminAuth: Auth | null = null;

function resolveFirebaseProjectId(): string | undefined {
  const fromEnv = (
    process.env.FIREBASE_PROJECT_ID ||
    process.env.GOOGLE_CLOUD_PROJECT ||
    ''
  ).trim();
  if (fromEnv) return fromEnv;

  try {
    const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (typeof parsed?.projectId === 'string' && parsed.projectId.trim()) {
        return parsed.projectId.trim();
      }
    }
  } catch {
    // Ignore missing/unreadable optional Firebase config on non-Firebase hosts (e.g. Vercel)
  }

  return undefined;
}

export function getLazyAdminAuth(): Auth {
  if (!cachedAdminAuth) {
    if (!getApps().length) {
      const projectId = resolveFirebaseProjectId();
      initializeApp(projectId ? { projectId } : undefined);
    }
    cachedAdminAuth = getAuth();
  }
  return cachedAdminAuth;
}

export const adminAuth = {
  verifyIdToken: (token: string) => getLazyAdminAuth().verifyIdToken(token),
};
