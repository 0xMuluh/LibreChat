import { logger } from '@librechat/data-schemas';
import type { Request, Response, NextFunction } from 'express';
import { REFRESH_TOKEN_COOKIE, OPENID_USER_ID_COOKIE } from '~/oauth/csrf';
import { getValidOpenIdReuseUserId } from '~/auth/reuse';
import { roihuConfig } from './roihu';

/**
 * End this browser's access to the user's Reports sessions on Roihu: the router stops
 * accepting every routing cookie it has issued for the user, so the next person to sign
 * in on the same browser cannot reach them. The sessions keep running.
 */
export async function revokeWorkspaceSessions(
  userId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const config = roihuConfig(env);
  if (!config || !userId) {
    return;
  }
  const url = `${config.routerUrl.replace(/\/$/, '')}/users/${encodeURIComponent(userId)}/sign-out`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.routerSecret}` },
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) {
    throw new Error('Workspace session revocation failed');
  }
}

/**
 * Closes the Reports of the user a logout's signed cookies name, before the sign-in token is
 * checked: that token lasts 15 minutes, and a page left open logs out with one that has run out.
 */
export async function closeReportsOnLogout(
  req: Request,
  _res: Response,
  next: NextFunction,
): Promise<void> {
  const cookies = req.cookies as Record<string, string> | undefined;
  const userId =
    getValidOpenIdReuseUserId(cookies?.[REFRESH_TOKEN_COOKIE]) ??
    getValidOpenIdReuseUserId(cookies?.[OPENID_USER_ID_COOKIE]);
  if (userId) {
    try {
      await revokeWorkspaceSessions(userId);
    } catch (error) {
      logger.warn('[closeReportsOnLogout] Reports sessions could not be closed:', error);
    }
  }
  next();
}
