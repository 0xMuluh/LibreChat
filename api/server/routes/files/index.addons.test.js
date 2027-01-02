const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { loadWriteGuard } = require('~/test/helpers/addon');

let mockUploads;

jest.mock('~/server/services/Config', () => ({ getAppConfig: async () => ({}) }));
jest.mock('~/server/middleware', () => {
  const pass = (_req, _res, next) => next();
  return {
    createFileLimiters: () => ({ fileUploadIpLimiter: pass, fileUploadUserLimiter: pass }),
    createFileUsageLimiter: () => pass,
    configMiddleware: (req, _res, next) => {
      req.config = { paths: { uploads: mockUploads } };
      next();
    },
    requireJwtAuth: (req, _res, next) => {
      req.user = { id: 'user-1', role: 'USER' };
      next();
    },
    uaParser: pass,
  };
});

const mockAnswer = (path) => {
  const router = require('express').Router();
  router.post(path, (req, res) => res.status(200).json({ name: req.file?.originalname }));
  return router;
};
jest.mock('./files', () => mockAnswer('/'));
jest.mock('./images', () => mockAnswer('/'));
jest.mock('./avatar', () => mockAnswer('/'));
jest.mock('./speech', () => mockAnswer('/stt'));
jest.mock('~/server/routes/agents/v1', () => ({ avatar: mockAnswer('/:agent_id/avatar/') }));

describe('the write guard of an add-on on file uploads', () => {
  const guard = jest.fn(() => ({ allowed: true }));
  let app;

  beforeAll(async () => {
    await loadWriteGuard(guard);
    app = express();
    app.use('/api/files', await require('./index').initialize());
  });

  beforeEach(() => {
    mockUploads = fs.mkdtempSync(path.join(os.tmpdir(), 'guarded-uploads-'));
  });

  afterEach(() => {
    fs.rmSync(mockUploads, { recursive: true, force: true });
  });

  const upload = (url) =>
    request(app)
      .post(url)
      .attach('file', Buffer.from('counts'), { filename: 'counts.txt', contentType: 'text/plain' });
  const written = () =>
    fs.readdirSync(mockUploads, { recursive: true }).filter((name) => name.endsWith('.txt'));

  it.each(['/api/files', '/api/files/images'])(
    'is asked before an upload to %s, and a refused one leaves no file',
    async (url) => {
      guard.mockReturnValueOnce({ allowed: false, reason: 'There is no room for more files.' });

      const refused = await upload(url);

      expect(refused.status).toBe(423);
      expect(refused.body).toEqual({
        error: 'There is no room for more files.',
        message: 'There is no room for more files.',
      });
      expect(guard).toHaveBeenCalledTimes(1);
      expect(guard).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'user-1', conversationId: '', kind: 'file.upload' }),
      );
      expect(fs.readdirSync(mockUploads)).toEqual([]);

      const allowed = await upload(url);

      expect(allowed.status).toBe(200);
      expect(allowed.body).toEqual({ name: 'counts.txt' });
      expect(written()).toHaveLength(1);
    },
  );

  it('refuses an upload it could not check', async () => {
    guard.mockImplementationOnce(() => {
      throw new Error('no store');
    });

    const response = await upload('/api/files');

    expect(response.status).toBe(423);
    expect(response.body.error).toContain('could not be checked');
    expect(fs.readdirSync(mockUploads)).toEqual([]);
  });

  it.each(['/api/files/images/avatar', '/api/files/images/agents/agent-1/avatar'])(
    'is not asked about the picture sent to %s',
    async (url) => {
      const response = await request(app)
        .post(url)
        .attach('file', Buffer.from('png'), { filename: 'me.png', contentType: 'image/png' });

      expect(response.status).toBe(200);
      expect(guard).not.toHaveBeenCalled();
    },
  );
});
