import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { createWorkspaceHandler } from './workspace';

const owner = '507f1f77bcf86cd799439011';
const project = '507f1f77bcf86cd799439012';

function appFor(userId: string, exists = true) {
  const app = express();
  app.use((req, _res, next) => {
    Object.assign(req, { user: { id: userId } });
    next();
  });
  const getOwnedChatProject = jest.fn(async () => (exists ? { _id: project } : null));
  const handler = createWorkspaceHandler({ getOwnedChatProject } as Parameters<
    typeof createWorkspaceHandler
  >[0]);
  app.post('/projects/:projectId/workspace', async (req, res) => {
    await handler(req as Parameters<typeof handler>[0], res);
  });
  return { app, getOwnedChatProject };
}

describe('workspace identity bridge', () => {
  const originalSecret = process.env.OMICSBASE_AUTH_SECRET;
  beforeEach(() => {
    process.env.OMICSBASE_AUTH_SECRET = 'workspace-test-secret';
  });
  afterAll(() => {
    if (originalSecret === undefined) delete process.env.OMICSBASE_AUTH_SECRET;
    else process.env.OMICSBASE_AUTH_SECRET = originalSecret;
  });

  it('signs server-authenticated identity and project ownership, ignoring client identity', async () => {
    const { app, getOwnedChatProject } = appFor(owner);
    const response = await request(app)
      .post(`/projects/${project}/workspace`)
      .send({ userId: 'attacker' });
    expect(response.status).toBe(200);
    expect(getOwnedChatProject).toHaveBeenCalledWith(owner, project);
    expect(
      jwt.verify(response.body.ticket, 'workspace-test-secret', {
        audience: 'omicsbase-openhands',
        issuer: 'librechat',
      }),
    ).toMatchObject({ sub: owner, project_id: project, purpose: 'launch' });
    expect(response.headers['set-cookie'][0]).toMatch(/HttpOnly/);
    expect(response.headers['set-cookie'][0]).toMatch(/SameSite=Lax/);
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('with one Reports container per report, signs the ticket with no shared secret', async () => {
    process.env.OMICSBASE_REPORTS_MODE = 'containers';
    try {
      const response = await request(appFor(owner).app).post(`/projects/${project}/workspace`);
      expect(response.status).toBe(200);
      expect(() => jwt.verify(response.body.ticket, 'workspace-test-secret')).toThrow();
      expect(jwt.decode(response.body.ticket)).toMatchObject({ project_id: project, sub: owner });
    } finally {
      delete process.env.OMICSBASE_REPORTS_MODE;
    }
  });

  it('signs the engine cookie with the engine secret and the ticket with the Reports one', async () => {
    process.env.OMICSBASE_ENGINE_SECRET = 'engine-test-secret';
    try {
      const response = await request(appFor(owner).app).post(`/projects/${project}/workspace`);
      const cookie = response.headers['set-cookie'][0].split(';')[0].split('=')[1];
      const verify = { audience: 'omicsbase-openhands', issuer: 'librechat' };
      expect(jwt.verify(cookie, 'engine-test-secret', verify)).toMatchObject({
        purpose: 'project',
      });
      expect(() => jwt.verify(cookie, 'workspace-test-secret', verify)).toThrow();
      expect(jwt.verify(response.body.ticket, 'workspace-test-secret', verify)).toMatchObject({
        purpose: 'launch',
      });
    } finally {
      delete process.env.OMICSBASE_ENGINE_SECRET;
    }
  });

  it('does not issue credentials for another user’s project', async () => {
    const { app } = appFor(owner, false);
    const response = await request(app).post(`/projects/${project}/workspace`);
    expect(response.status).toBe(404);
    expect(response.headers['set-cookie']).toBeUndefined();
  });

  it('requires an authenticated user', async () => {
    const { app } = appFor('');
    expect((await request(app).post(`/projects/${project}/workspace`)).status).toBe(401);
  });
});
