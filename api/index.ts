import type { Express, Request, Response } from 'express';
import { createApiApp } from '../server.ts';
import { SigningSecretConfigError } from '../src/lib/sessionToken.ts';

let cachedApp: Express | null = null;
let cachedInitError: { status: number; code: string; error: string } | null =
  null;

function getOrCreateApp(): Express | null {
  if (cachedApp) return cachedApp;
  if (cachedInitError) return null;

  try {
    cachedApp = createApiApp({ trustProxy: 1 });
    return cachedApp;
  } catch (err: unknown) {
    if (err instanceof SigningSecretConfigError) {
      console.error('[POMOS][Vercel] Server configuration error:', err.message);
      cachedInitError = {
        status: 500,
        code: 'SERVER_CONFIG_ERROR',
        error:
          'Server authentication secret is not configured. Set POMOS_TOKEN_SECRET (at least 32 characters) in Vercel Environment Variables and redeploy.',
      };
      return null;
    }

    console.error('[POMOS][Vercel] Unexpected API initialization error:', err);
    cachedInitError = {
      status: 500,
      code: 'SERVER_INIT_ERROR',
      error:
        'Backend initialization failed. Check server environment variables and database configuration.',
    };
    return null;
  }
}

export default function handler(req: Request, res: Response) {
  const app = getOrCreateApp();
  if (!app) {
    const failure = cachedInitError ?? {
      status: 500,
      code: 'SERVER_INIT_ERROR',
      error: 'Backend is unavailable.',
    };
    res.statusCode = failure.status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(
      JSON.stringify({
        error: failure.error,
        code: failure.code,
      })
    );
    return;
  }

  return app(req, res);
}
