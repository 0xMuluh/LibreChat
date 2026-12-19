import jwt from 'jsonwebtoken';
import { randomBytes } from 'node:crypto';
import { isValidObjectIdString } from '@librechat/data-schemas';
import type { ChatProjectMethods } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import { workspaceURLs } from './deployment';

/**
 * With one Reports container per report (OMICSBASE_REPORTS_MODE=containers) no Reports service
 * holds OMICSBASE_AUTH_SECRET: a session reads the report from the ticket without checking its
 * signature, behind its own session key. The ticket is then signed with a key of this process
 * only, so it opens nothing that checks OmicsBase's secret.
 */
const TICKET_KEY = randomBytes(32).toString('hex');

interface WorkspaceRequest extends Request {
  user?: { id: string; _id?: { toString(): string } };
}

export function createWorkspaceHandler(
  deps: Pick<ChatProjectMethods, 'getOwnedChatProject'>,
): (req: WorkspaceRequest, res: Response) => Promise<Response> {
  return async (req, res) => {
    const userId = req.user?.id ?? req.user?._id?.toString() ?? '';
    const projectId = req.params.projectId;
    if (!userId) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    if (typeof projectId !== 'string' || !isValidObjectIdString(projectId)) {
      return res.status(400).json({ error: 'Invalid project ID' });
    }
    const secret = process.env.OMICSBASE_AUTH_SECRET;
    if (!secret) {
      return res.status(503).json({ error: 'Workspace authentication is not configured' });
    }
    try {
      if (!(await deps.getOwnedChatProject(userId, projectId))) {
        return res.status(404).json({ error: 'Project not found' });
      }
      const urls = workspaceURLs();
      const options = {
        algorithm: 'HS256' as const,
        issuer: 'librechat',
        audience: 'omicsbase-openhands',
        subject: userId,
      };
      // The project cookie goes to the notes engine, the launch ticket to Reports; each
      // is signed with that service's own secret.
      const engineSecret = process.env.OMICSBASE_ENGINE_SECRET || secret;
      const session = jwt.sign({ purpose: 'project', project_id: projectId }, engineSecret, {
        ...options,
        expiresIn: '1h',
      });
      const ticketKey = process.env.OMICSBASE_REPORTS_MODE === 'containers' ? TICKET_KEY : secret;
      const ticket = jwt.sign({ purpose: 'launch', project_id: projectId }, ticketKey, {
        ...options,
        expiresIn: '2m',
      });
      res.cookie(`omicsbase_project_${projectId}`, session, {
        httpOnly: true,
        secure: urls.secureCookies,
        sameSite: 'lax',
        path: '/',
        maxAge: 60 * 60 * 1000,
      });
      res.setHeader('Cache-Control', 'no-store');
      const { secureCookies: _secureCookies, ...publicUrls } = urls;
      return res.json({ ticket, userId, ...publicUrls });
    } catch {
      return res.status(500).json({ error: 'Could not authorize workspace' });
    }
  };
}
